// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup -> Feeds & MCP (the Extensions & API rows): the local automation API (off by default) with its two scoped tokens,
// limits and a connection test, the signed webhook, copy-paste snippets, the activity log and the *.kerf.json modules. Each is
// one row (Setup's Block): its name, one line, its switch or button on the right, the technical text folded under Details.

import { copyOut } from "../copyOut";
import { useEffect, useState } from "react";
import { explainError } from "../errors";
import { cx, fmtClock } from "../format";
import { share } from "../shareMode";
import { post } from "../store";
import { toast, toastError } from "../toast";
import type { ExtSelfTest, ExtStatus } from "../types";
import { HOOK_EXAMPLE_LABELS, HOOK_REFUSALS, hookExample, hookState, limitsText, maskedSecret, windowProblem, type HookExampleKind } from "../webhook";
import { Block, Note, StateWord, Switch } from "./setup/shared";
import { ActionButton, ConfirmButton, EmptyState, ErrorLine } from "./ui";

async function copy(text: string, what: string) {
  // a token and a secret are drawn as dots in the dialog of a clipboard that is closed (src/copyOut.ts)
  if (await copyOut(text, `the ${what[0].toLowerCase()}${what.slice(1)}`, { secret: /token|secret/i.test(what) })) toast(`${what} copied`, "ok");
}

/** One scoped token: masked, Show / Copy / Rotate (Rotate asks twice: scripts using it stop working). */
function TokenBlock(props: { scope: "read" | "trade"; token: string | null; file: string; onRotated: (next: ExtStatus) => void }) {
  const [reveal, setReveal] = useState(false);
  const read = props.scope === "read";
  const masked = props.token ? `${"•".repeat(10)}${props.token.slice(-6)}` : "None yet: switching the API on creates it";
  return (
    <div className="rounded-ctl border border-line bg-panel p-3">
      <div className="flex items-baseline gap-2">
        <span className="font-sans text-read font-semibold text-fg-strong">{read ? "Read-Only Token" : "Trade Token"}</span>
        <span className={cx("chip", read ? "border-line-strong text-fg-dim" : "border-ink-600 text-fg-strong")}>Scope: {props.scope}</span>
      </div>
      <div className="mt-1 text-read leading-snug text-fg-dim">
        {read ? "GET endpoints and the event stream only: any POST answers 403 insufficient_scope. For dashboards, Telegram alerts and analytics." : "Signals, tasks and emergency commands, under Max Order USD, Allowed Markets, the rate buckets, the stale-data guard and CertifiedOrderBatch."}
      </div>
      <div className="num mt-2 truncate rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-read text-fg-strong" title={props.token ? `stored in ${props.file}` : undefined}>
        {props.token && share.on() ? share.secret(props.token) : reveal && props.token ? props.token : masked}
      </div>
      <div className="mt-2.5 flex gap-2">
        {props.token && (
          <button type="button" className="btn" onClick={() => setReveal(!reveal)}>
            {reveal ? "Hide" : "Show"}
          </button>
        )}
        <button type="button" className="btn" disabled={!props.token} onClick={() => props.token && void copy(props.token, read ? "Read-Only token" : "Trade token")}>
          Copy
        </button>
        <ConfirmButton
          confirmLabel="Confirm rotate"
          title="A new random 256-bit token; scripts using the current one stop working until they get the new one"
          onError={(message) => message && toast(message, "error")}
          onConfirm={async () => {
            const next = await post<ExtStatus>("/api/extensions/rotate-token", { scope: props.scope });
            props.onRotated(next);
            setReveal(false);
            toast(`New ${read ? "Read-Only" : "Trade"} token generated - the old one no longer works`, "ok");
          }}
        >
          Rotate
        </ConfirmButton>
      </div>
    </div>
  );
}

/** The webhook's secret: masked, Show / Copy / Rotate (Rotate asks twice: every sender using it stops being accepted). */
function HookSecret(props: { secret: string | null; file: string; onRotated: (next: ExtStatus) => void; onError: (message: string) => void }) {
  const [reveal, setReveal] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <span className="label w-[72px] shrink-0">Secret</span>
      <span className="num min-w-0 flex-1 truncate rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-read text-fg-strong" title={props.secret ? `stored in ${props.file}` : undefined} data-hook-secret>
        {props.secret && share.on() ? share.secret(props.secret) : reveal && props.secret ? props.secret : maskedSecret(props.secret)}
      </span>
      {props.secret && (
        <button type="button" className="btn" onClick={() => setReveal(!reveal)}>
          {reveal ? "Hide" : "Show"}
        </button>
      )}
      <button type="button" className="btn" disabled={!props.secret} onClick={() => props.secret && void copy(props.secret, "Webhook secret")}>
        Copy
      </button>
      <ConfirmButton
        confirmLabel="Confirm rotate"
        title="A new random 256-bit secret. Every sender signing with the current one is refused (401 bad_signature) until it uses the new one."
        onError={props.onError}
        onConfirm={async () => {
          props.onRotated(await post<ExtStatus>("/api/extensions/rotate-hook-secret", {}));
          setReveal(false);
          toast("New webhook secret generated - signatures made with the old one are refused now", "ok");
        }}
      >
        Rotate
      </ConfirmButton>
    </div>
  );
}

/** The signed webhook: its switch on the row; the address, secret, replay window, counters and programs that sign a request the way the desk checks it fold under Details. */
function WebhookSection(props: { status: ExtStatus; onStatus: (next: ExtStatus) => void }) {
  const hook = props.status.webhook;
  const [windowText, setWindowText] = useState<string | null>(null);
  const [kind, setKind] = useState<HookExampleKind>("curl");
  const [error, setError] = useState("");
  const state = hookState(hook, props.status.enabled);
  const typed = windowText ?? String(hook.window_s);
  const windowBad = windowProblem(typed, hook.window_range_s);
  const example = hookExample(kind, { url: hook.url, secretFile: hook.secret_file || "kerf-hook.secret" });
  return (
    <Block
      id="webhook"
      title="Signed webhook"
      hint="Lets a relay or a strategy runner on this computer send signed signals, without holding a token."
      aside={
        <>
          <span data-hook-state>
            <StateWord on={state.on}>{state.label}</StateWord>
          </span>
          <Switch
            checked={hook.enabled}
            label="Enable Signed Webhook"
            onChange={(on) =>
              post<ExtStatus>("/api/extensions/config", { webhook: on })
                .then((next) => {
                  props.onStatus(next);
                  setError("");
                  toast(on ? "Signed webhook on" : "Signed webhook off - every request now answers 404", "ok");
                })
                .catch((e: unknown) => setError(explainError(e)))
            }
          />
        </>
      }
      detailsLabel="Address, secret and examples"
      details={
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="label w-[72px] shrink-0">URL</span>
            <span className="num min-w-0 flex-1 truncate rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-read text-fg-strong" data-hook-url>
              {hook.url}
            </span>
            <button type="button" className="btn" onClick={() => void copy(hook.url, "Webhook URL")}>
              Copy
            </button>
          </div>
          <HookSecret secret={hook.secret} file={hook.secret_file} onRotated={props.onStatus} onError={setError} />
          <div className="flex items-center gap-2">
            <span className="label w-[72px] shrink-0">Window</span>
            <input
              className={cx("field w-24", windowBad && "field-bad")}
              type="number"
              min={hook.window_range_s[0]}
              max={hook.window_range_s[1]}
              step={1}
              value={typed}
              aria-label="Replay window in seconds"
              onChange={(e) => setWindowText(e.target.value)}
              title="A request is accepted only when its timestamp is this close to this machine's clock"
            />
            <span className="min-w-0 flex-1 text-read text-fg-dim">
              Seconds, {hook.window_range_s[0]} to {hook.window_range_s[1]}: how far a request's timestamp may be from this machine's clock.
            </span>
            <ActionButton
              blocked={windowBad ? `Window: ${windowBad}.` : null}
              disabled={Number(typed) === hook.window_s}
              onError={setError}
              onClick={async () => {
                const seconds = Number(typed);
                props.onStatus(await post<ExtStatus>("/api/extensions/config", { webhook_window_s: seconds }));
                setWindowText(null);
                toast(`Webhook window saved: ${seconds} s`, "ok");
              }}
            >
              Save
            </ActionButton>
          </div>
          <div className="num rounded-ctl border border-line-strong bg-input px-3 py-2 text-read text-fg-dim">
            <div>
              Accepted{" "}
              <span className="text-fg" data-hook-accepted>
                {hook.accepted}
              </span>{" "}
              · refused{" "}
              <span className={hook.refused > 0 ? "text-amber" : "text-fg"} data-hook-refused>
                {hook.refused}
              </span>
            </div>
            <div className="font-sans text-fg-dim">{limitsText(hook)}.</div>
          </div>
          <Note>
            The desk listens on <span className="num text-fg-dim">127.0.0.1</span> only. A service on another machine (an alert service, a hosted bot) cannot reach it: run a relay on this computer that receives the alert, signs it as in the examples below and forwards it.
          </Note>
          <div>
            <div className="mb-1 flex items-center gap-2">
              <span className="seg-group grid-flow-col">
                {(Object.keys(HOOK_EXAMPLE_LABELS) as HookExampleKind[]).map((value) => (
                  <button key={value} type="button" aria-pressed={kind === value} className={cx("seg px-2", kind === value && "seg-on")} onClick={() => setKind(value)}>
                    {HOOK_EXAMPLE_LABELS[value]}
                  </button>
                ))}
              </span>
              <span className="min-w-0 flex-1 text-read text-fg-dim">The secret is read from its file when the program runs; it is not in the text.</span>
              <button type="button" className="btn shrink-0" onClick={() => void copy(example, `${HOOK_EXAMPLE_LABELS[kind]} example`)}>
                Copy
              </button>
            </div>
            <pre className="num max-h-[260px] overflow-auto whitespace-pre rounded-ctl border border-line-strong bg-input p-2.5 text-read leading-[15px] text-fg" data-hook-example>
              {example}
            </pre>
          </div>
          <Note>
            Signature: <span className="num text-fg-dim">X-Kerf-Signature: v1=&lt;hex HMAC-SHA256(secret, "&lt;timestamp&gt;.&lt;raw body&gt;")&gt;</span> with <span className="num text-fg-dim">X-Kerf-Timestamp</span> in milliseconds. Optional:{" "}
            <span className="num text-fg-dim">Idempotency-Key</span> (the signal_id when the body has none), <span className="num text-fg-dim">X-Kerf-Source</span>. Refusals:{" "}
            {HOOK_REFUSALS.map(([status, code, why], index) => (
              <span key={code} title={why}>
                {index > 0 && ", "}
                <span className="num text-fg-dim">
                  {status} {code}
                </span>
              </span>
            ))}
            .
          </Note>
        </div>
      }
    >
      {hook.enabled && !props.status.enabled && <div className="text-read text-amber">The automation API is off: the webhook answers 404 until Enable Local Automation API is on.</div>}
      <ErrorLine message={error} />
    </Block>
  );
}

type Snippet = "curl" | "python" | "signal";

function snippetText(kind: Snippet, base: string, read: string, trade: string): string {
  switch (kind) {
    case "curl":
      return [
        "# Read (Read-Only token). Windows PowerShell 5.1: type curl.exe instead of curl.",
        `curl -s -H "Authorization: Bearer ${read}" ${base}/capabilities`,
        "",
        "# A signal (Trade token). Send it twice: the second answer says \"deduplicated\": true.",
        `curl -s -X POST -H "Authorization: Bearer ${trade}" -H "Content-Type: application/json" \\`,
        `  -d '{"signal_id":"curl-demo-1","action":"maker_buy","coin":"BTC","size_usd":25,"sl_pct":1.5,"source":"curl"}' \\`,
        `  ${base}/signals`,
      ].join("\n");
    case "python":
      return [
        "import json, urllib.error, urllib.request",
        "",
        `BASE = "${base}"`,
        `READ, TRADE = "${read}", "${trade}"`,
        "",
        "def call(method, path, token, body=None):",
        "    request = urllib.request.Request(BASE + path, method=method,",
        "        data=None if body is None else json.dumps(body).encode(),",
        "        headers={\"Authorization\": \"Bearer \" + token, \"Content-Type\": \"application/json\"})",
        "    try:",
        "        with urllib.request.urlopen(request, timeout=10) as answer:",
        "            return json.load(answer)",
        "    except urllib.error.HTTPError as refused:  # {\"ok\": false, \"error\": {code, message, hint}}",
        "        return json.load(refused)",
        "",
        "print(call(\"GET\", \"/capabilities\", READ)[\"data\"][\"version\"])",
        "signal = {\"signal_id\": \"py-demo-1\", \"action\": \"maker_buy\", \"coin\": \"BTC\",",
        "          \"size_usd\": 25, \"sl_pct\": 1.5, \"source\": \"python\"}",
        "print(call(\"POST\", \"/signals\", TRADE, signal))",
        "print(call(\"POST\", \"/signals\", TRADE, signal)[\"data\"][\"deduplicated\"])  # True",
      ].join("\n");
    case "signal":
      return JSON.stringify({ signal_id: "tv-BTC-long-001", action: "maker_buy", coin: "BTC", size_usd: 250, sl_pct: 1.5, tp_pct: 3, source: "tv-strategy" }, null, 2);
  }
}

function Snippets(props: { base: string; read: string | null; trade: string | null }) {
  const [kind, setKind] = useState<Snippet>("curl");
  const [embed, setEmbed] = useState(false);
  const shown = snippetText(kind, props.base, "<READ_TOKEN>", "<TRADE_TOKEN>");
  const copied = snippetText(kind, props.base, embed && props.read ? props.read : "<READ_TOKEN>", embed && props.trade ? props.trade : "<TRADE_TOKEN>");
  return (
    <Block
      row="api-quick-start"
      title="Quick start"
      hint="Snippets to copy for the automation API: cURL, Python and a signal as JSON."
      aside={
        <>
          <span className="seg-group grid-flow-col">
            {(
              [
                ["curl", "cURL"],
                ["python", "Python"],
                ["signal", "Signal JSON"],
              ] as const
            ).map(([value, label]) => (
              <button key={value} type="button" aria-pressed={kind === value} className={cx("seg px-2", kind === value && "seg-on")} onClick={() => setKind(value)}>
                {label}
              </button>
            ))}
          </span>
          <button type="button" className="btn" onClick={() => void copy(copied, kind === "signal" ? "Signal JSON" : `${kind === "curl" ? "cURL" : "Python"} snippet`)}>
            Copy
          </button>
        </>
      }
      detailsLabel="The snippet"
      details={
        <div className="space-y-2">
          <pre className="num max-h-[220px] overflow-auto whitespace-pre rounded-ctl border border-line-strong bg-input p-2.5 text-read leading-[15px] text-fg">{shown}</pre>
          <div className="flex items-start justify-between gap-3">
            <span className="text-read leading-snug text-fg-dim">
              {kind === "signal" ? (
                <>
                  Actions: maker_buy · maker_sell · ladder (side) · pair_open (leg_b, direction) · close_position (fraction, maker) · cancel_all · flatten_all - or max_risk_usd instead of size_usd (needs sl_pct). A repeated signal_id within 10
                  minutes never trades twice.
                </>
              ) : (
                <>Tokens are shown as placeholders. Switch on Insert real tokens to put the real ones into the copied text, and keep it out of chats and repos.</>
              )}
            </span>
            {kind !== "signal" && (
              <label className="flex shrink-0 items-center gap-2 text-read text-fg-dim">
                Insert real tokens
                <Switch checked={embed} onChange={setEmbed} label="Insert real tokens" />
              </label>
            )}
          </div>
        </div>
      }
    />
  );
}

function SelfTestResult(props: { result: ExtSelfTest }) {
  const r = props.result;
  return (
    <div className={cx("rounded-ctl border p-3", r.ok ? "border-line-strong bg-panel" : "border-ask/50 bg-ask/10")}>
      <div className="flex items-baseline gap-2">
        <span className={cx("font-sans text-read font-semibold", r.ok ? "text-fg-strong" : "text-ask")}>{r.ok ? "✓ Connection OK" : r.status === "OFF" ? "× The API is off" : "× Some checks failed"}</span>
        <span className="num text-read text-fg-dim">
          {r.status === "LISTENING" ? `listening ${r.listening}` : "off"} · stream clients {r.clients} · modules {r.modules.enabled}/{r.modules.loaded}
          {r.modules.errors > 0 && <span className="text-ask"> ({r.modules.errors} with errors)</span>}
          {r.duration_ms != null && ` · ${r.duration_ms.toFixed(0)} ms`}
        </span>
      </div>
      <ul className="mt-1.5 space-y-0.5">
        {r.checks.map((check) => (
          <li key={check.name} className="flex items-baseline gap-2 text-read">
            <span className={cx("w-3 shrink-0 font-bold", check.ok ? "text-fg-strong" : "text-ask")}>{check.ok ? "✓" : "×"}</span>
            <span className="w-[170px] shrink-0 text-fg">{check.name}</span>
            <span className="num min-w-0 truncate text-fg-dim" title={check.detail}>
              {check.detail}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ActivityLog(props: { status: ExtStatus }) {
  const rows = props.status.activity;
  return (
    <Block
      row="api-activity-log"
      title="API activity log"
      hint={rows.length === 0 ? "No requests yet. Run the cURL snippet or the Test API Connection button." : `The last ${rows.length} of 20 requests.`}
      aside={<span className="num text-read text-fg-dim">Requests {props.status.requests} · refused {props.status.refused}</span>}
      details={
        rows.length === 0 ? undefined : (
          <div className="max-h-[210px] overflow-auto rounded-ctl border border-line">
            <table className="w-full">
              <thead>
                <tr>
                  {["Time", "Request", "Source", "Scope", "Status", "Reason"].map((h) => (
                    <th key={h} className="th bg-ink-800">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={`${row.t_ms}-${index}`}>
                    <td className="td text-fg-dim">{fmtClock(row.t_ms)}</td>
                    <td className="td max-w-[220px] truncate text-fg" title={`${row.method} ${row.path}`}>
                      <span className="text-fg-dim">{row.method}</span> {row.path.replace("/api/ext/v1", "")}
                    </td>
                    <td className="td text-sky">{row.source ?? "-"}</td>
                    <td className="td text-fg-dim">{row.scope ?? "-"}</td>
                    <td className={cx("td font-semibold", row.status < 300 ? "text-fg-strong" : row.status === 429 || row.status === 409 ? "text-amber" : "text-ask")}>{row.status}</td>
                    {/* a long reason wraps in its column: the log never scrolls sideways */}
                    <td className="td min-w-[140px] whitespace-normal break-words text-fg-dim" title={row.reason ?? ""}>
                      {row.reason ?? (row.status < 300 ? "ok" : "")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
      detailsLabel="The requests"
    />
  );
}

/** The last answer about the API: the section opens on it, so its rows do not push down what stands under them a moment later. */
let lastStatus: ExtStatus | null = null;

/** Reads it before the section is opened (Setup does, as it opens). A refusal is said by the section itself, which asks again. */
export function readExtensionsAhead(): void {
  post<ExtStatus>("/api/extensions/status").then((next) => (lastStatus = next)).catch(() => {});
}

const capText = (status: ExtStatus): string => (status.max_order_usd == null ? "" : String(status.max_order_usd));

/** `level`: Basic holds the switch of the API and its test; the webhook, the snippets, the log and the modules are in All settings (the search finds them all the same). */
export function ExtensionsTab(props: { level?: "basic" | "advanced" }) {
  const [status, setStatus] = useState<ExtStatus | null>(lastStatus);
  const [maxUsd, setMaxUsd] = useState<string | null>(() => (lastStatus ? capText(lastStatus) : null));
  const [allowed, setAllowed] = useState<string | null>(() => (lastStatus ? lastStatus.allowed_coins.join(", ") : null));
  const [test, setTest] = useState<ExtSelfTest | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");

  // Counters and the activity log move while the tab is open: refresh every 2 s.
  useEffect(() => {
    let alive = true;
    const load = () =>
      post<ExtStatus>("/api/extensions/status")
        .then((next) => {
          if (!alive) return;
          lastStatus = next;
          setStatus(next);
          setMaxUsd((current) => (current === null ? capText(next) : current));
          setAllowed((current) => (current === null ? next.allowed_coins.join(", ") : current));
        })
        .catch((e: Error) => alive && setError(e.message));
    load();
    const timer = setInterval(load, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  if (!status) return <EmptyState name="api-loading" title={error ? "The automation API could not be read" : "Reading the automation API…"} hint={error || undefined} />;
  // an empty field is no cap ("none"); a number is a cap of $10 to $10,000,000
  const noCap = (maxUsd ?? "").trim() === "";
  const maxNumber = noCap ? null : Number(maxUsd);
  const maxProblem = maxNumber !== null && !(maxNumber >= 10 && maxNumber <= 10_000_000) ? "between $10 and $10,000,000, or empty for no cap" : null;
  const allowedText = allowed ?? "";
  const allowedSaved = status.allowed_coins.join(", ");
  const modules = status.extensions.modules;
  const runTest = async () => {
    setTesting(true);
    try {
      const result = await post<ExtSelfTest>("/api/extensions/self-test");
      setTest(result);
      toast(result.ok ? `API connection OK - ${result.checks.length} checks passed` : result.status === "OFF" ? "The API is off - switch it on first" : "API connection test: some checks failed", result.ok ? "ok" : "error");
    } catch (e) {
      toastError("Test API Connection", e);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="grp-rows">
      <Block
        id="extensions"
        title="Local automation API"
        hint="For your own scripts and bots on this computer. Off by default; web pages can never use it."
        aside={
          <>
            {status.enabled ? (
              <span className="chip border-ink-600 text-fg-strong">
                <span className="pulse h-1.5 w-1.5 rounded-full bg-fg-strong" /> listening <span className="num normal-case tracking-normal">{status.listening}</span>
              </span>
            ) : (
              <StateWord on={false} />
            )}
            <ActionButton disabled={testing} onError={setError} onClick={runTest}>
              {testing ? "Testing…" : "Test API Connection"}
            </ActionButton>
            <Switch
              checked={status.enabled}
              label="Enable Local Automation API"
              onChange={(on) =>
                post<ExtStatus>("/api/extensions/config", { enabled: on })
                  .then((next) => {
                    setStatus(next);
                    toast(on ? `Automation API on - listening on ${next.listening} (loopback only)` : "Automation API off - every request now answers 404", "ok");
                  })
                  .catch((e: Error) => setError(e.message))
              }
            />
          </>
        }
        detailsLabel="Tokens, limits and the connection"
        details={
          <div className="space-y-2">
            <div className="num rounded-ctl border border-line-strong bg-input px-3 py-2 text-read text-fg-dim">
              <div>
                Base URL <span className="text-fg">{status.base_url}</span> · schema <span className="text-fg">{status.schema}</span> · stream clients <span className="text-fg">{status.clients}</span> · signals remembered{" "}
                <span className="text-fg">{status.signals_remembered}</span>
              </div>
              <div className="font-sans text-fg-faint">
                Loopback only · every request needs <span className="num text-fg-dim">Authorization: Bearer &lt;token&gt;</span> · a request with an Origin or Sec-Fetch header (a browser) is refused · reads {status.limits.read_per_s}/s, trading{" "}
                {status.limits.trade_per_s}/s (429 beyond) · stream heartbeat every {status.limits.heartbeat_ms / 1000} s.
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <TokenBlock scope="read" token={status.read_token} file={status.read_token_file} onRotated={setStatus} />
              <TokenBlock scope="trade" token={status.trade_token} file={status.trade_token_file} onRotated={setStatus} />
            </div>
            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5">
              <span className="label">Max order</span>
              <span className="flex items-center gap-2">
                <input
                  className={cx("field w-32", maxProblem && "field-bad")}
                  type="number"
                  min={10}
                  step="any"
                  value={maxUsd ?? ""}
                  placeholder="no cap"
                  onChange={(e) => setMaxUsd(e.target.value)}
                  title="The largest task an extension may start, in USD notional; empty for no cap. Manual trading is not affected."
                />
                <span className="text-read text-fg-dim">USD per task, empty for no cap (above it: 403 extension_cap)</span>
              </span>
              <ActionButton
                blocked={maxProblem ? `Max order: ${maxProblem}.` : null}
                disabled={maxNumber === status.max_order_usd}
                onError={setError}
                onClick={async () => {
                  setStatus(await post<ExtStatus>("/api/extensions/config", { max_order_usd: maxNumber ?? "none" }));
                  toast(maxNumber === null ? "Extensions: no cap on a task" : `Max extension order saved: ${maxNumber.toLocaleString("en-US")}`, "ok");
                }}
              >
                Save
              </ActionButton>
              <span className="label">Allowed markets</span>
              <input
                className="field"
                placeholder="Empty means all markets, e.g. BTC, ETH, xyz:NVDA"
                value={allowedText}
                onChange={(e) => setAllowed(e.target.value)}
                title="Comma-separated market names extensions may trade (403 coin_not_allowed for any other). Read-only access is never limited."
              />
              <ActionButton
                disabled={allowedText.replace(/\s/g, "") === allowedSaved.replace(/\s/g, "")}
                onError={setError}
                onClick={async () => {
                  const next = await post<ExtStatus>("/api/extensions/config", { allowed_coins: allowedText });
                  setStatus(next);
                  setAllowed(next.allowed_coins.join(", "));
                  toast(next.allowed_coins.length ? `Extensions may trade: ${next.allowed_coins.join(", ")}` : "Extensions may trade every market", "ok");
                }}
              >
                Save
              </ActionButton>
            </div>
          </div>
        }
      >
        {test && <SelfTestResult result={test} />}
        <ErrorLine message={error} />
      </Block>

      {props.level !== "basic" && <WebhookSection status={status} onStatus={setStatus} />}

      {props.level !== "basic" && <Snippets base={status.base_url} read={status.read_token} trade={status.trade_token} />}

      {props.level !== "basic" && <ActivityLog status={status} />}

      {props.level !== "basic" && <Block
        row="extension-modules"
        title="Extension modules"
        hint="Small data files for radar rules and quick presets. Data only, never code."
        aside={
          <ActionButton
            onError={setError}
            onClick={async () => {
              const next = await post<ExtStatus>("/api/extensions/reload");
              setStatus(next);
              toast(`Modules reloaded: ${next.extensions.modules.length}`, "ok");
            }}
          >
            Reload
          </ActionButton>
        }
        detailsLabel={`${modules.length === 0 ? "No modules" : `${modules.length} module${modules.length === 1 ? "" : "s"}`} and where they live`}
        details={
          <div className="space-y-2">
            <Note>
              Declarative <span className="num text-fg-dim">*.kerf.json</span> files - radar rules (highlight + alert + stream event) and quick presets for pairs, ladders and Guard profiles. Data only: a module can never run code, reach the network or place an order. Put
              them in:{" "}
              {status.extensions.dirs.map((dir, i) => (
                <span key={dir} className="num text-fg-dim">
                  {i > 0 && " or "}
                  {dir}
                </span>
              ))}
            </Note>
            {modules.length === 0 ? (
              <EmptyState name="no-modules" title="No modules found" hint="Copy examples/extensions/weekend-dislocation-alert.kerf.json into one of the folders above, then press Reload." />
            ) : (
              <div className="divide-y divide-line rounded-ctl border border-line">
                {modules.map((module) => (
                  <div key={module.file} className={cx("flex items-center gap-2 px-2 py-1.5", module.error && "bg-ask/[0.06]")}>
                    <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", module.error ? "bg-ask" : module.enabled ? "bg-fg-strong" : "bg-ink-600")} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-fg" title={module.file}>
                        {module.name} <span className="num text-read text-fg-faint">{module.id}</span>
                      </div>
                      <div className={cx("truncate text-read", module.error ? "text-ask" : "text-fg-dim")} title={module.error ?? module.description}>
                        {module.error ?? (module.description || "No description")}
                      </div>
                    </div>
                    {!module.error && (
                      <span className="num shrink-0 text-read text-fg-dim">
                        {module.rules} rule{module.rules === 1 ? "" : "s"} · {module.presets} preset{module.presets === 1 ? "" : "s"}
                      </span>
                    )}
                    <Switch
                      checked={module.enabled}
                      title={module.enabled ? "On - click to switch the module off" : "Off - click to switch the module on"}
                      label={`Module ${module.name}`}
                      onChange={(on) =>
                        post<ExtStatus>("/api/extensions/module", { id: module.id, on })
                          .then((next) => {
                            setStatus(next);
                            toast(`Module ${module.name} ${on ? "on" : "off"}`, "ok");
                          })
                          .catch((e: Error) => setError(e.message))
                      }
                    />
                  </div>
                ))}
              </div>
            )}
            <Note>
              Docs: <span className="num text-fg-dim">docs/extensions.md</span>, <span className="num text-fg-dim">docs/openapi.yaml</span> · examples: <span className="num text-fg-dim">python-signal-bridge.py</span>,{" "}
              <span className="num text-fg-dim">telegram-alert-forwarder.py</span>, <span className="num text-fg-dim">tradingview-local-adapter.py</span>
            </Note>
          </div>
        }
      />}
    </div>
  );
}
