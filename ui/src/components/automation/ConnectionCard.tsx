// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The two panels of the AI assistant page that connect one (v1.3.1, look-131/simple/simple-ai): "What it may do" (the switches of the MCP server and of
// proposals, and what is true whatever they say), and "Connect" (the text for the assistant, the test). The settings are the desk's
// (`POST /api/mcp/config`), the words and the test are src/connectAi.ts: the panels cannot drift from Setup or from the Connect your AI panel.
// "Propose orders" is Setup's Read-only the other way round, so that switch is not here a second time.

import { copyOut } from "../../copyOut";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PROPOSE_SWITCH_TITLE, connectFacts, plainResult, runConnectionTest, type ConnectFacts, type TestOutcome } from "../../connectAi";
import { enterDeskMode } from "../../deskShell";
import { configText, stdioShort } from "../../mcp";
import { configureMcp } from "../../mcpStore";
import { autoWords, proposalRefusalSaid, type AutoSends } from "../../proposals";
import { post, useSessionRole, useStore } from "../../store";
import { toast, toastError } from "../../toast";
import type { McpView } from "../../types";
import { sendMcp } from "../McpInspector";
import { Icon } from "../Rows";
import { Empty, Notice, PagePanel } from "../page/parts";
import { ErrorLine } from "../ui";
import { SwitchRow } from "./parts";

let ids = 1_000;

export function useConnectFacts(view: McpView | null): ConnectFacts | null {
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const viewOnly = useSessionRole() === "view-only";
  return view ? connectFacts(view, { sandbox, viewOnly }) : null;
}

/** Copies the text an assistant needs (the block for its settings, with the paths of this computer). */
export function CopyText(props: { view: McpView; lime?: boolean; className?: string }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    // a window that keeps the clipboard closed: the desk's dialog has the text, to copy by hand (src/copyOut.ts)
    setCopied((await copyOut(configText(props.view), "the text for your assistant")) ? "copied" : "failed");
    setTimeout(() => setCopied("idle"), 2500);
  };
  return (
    <button type="button" className={`btn ${props.lime ? "btn-lime" : ""} ${props.className ?? ""}`} data-mcp-copy="config" title="Copies the text for your assistant's settings (the MCP server block, with the paths of this computer)" onClick={() => void copy()}>
      {copied === "copied" ? "Copied" : copied === "failed" ? "Not copied" : "Copy the text"}
    </button>
  );
}

/** Why a test proposal cannot be sent now, or null. On a Live desk a confirmed one would be a real order, so there is none. */
export function testProposalOff(facts: ConnectFacts, live: boolean): string | null {
  if (facts.sandbox) return null;
  if (live) return "Paper only: on a Live desk a confirmed test would be a real order";
  if (!facts.serving) return "Turn on Read first";
  return facts.mayPropose ? null : "Turn on Propose orders first";
}

/** One $20 proposal, to see the card and its two buttons: the sandbox's own agent, or this desk's server asked as an assistant asks it. */
export function TestProposal(props: { facts: ConnectFacts; className?: string }) {
  const { facts } = props;
  const [sending, setSending] = useState(false);
  const live = useStore((s) => s.hello?.exec_mode === "live");
  const coin = useStore((s) => s.state?.selected.coin);
  const off = testProposalOff(facts, live);
  const send = async () => {
    setSending(true);
    try {
      if (facts.sandbox) {
        // the sandbox's own agent proposes: the switch beside it says so, or the page would read "off" over an order that waits
        if (!facts.mayPropose) await configureMcp({ read_only: false });
        await post("/api/proposals/simulate", { coin });
      } else {
        const answer = await sendMcp(false, (ids += 1), "tools/call", { name: "propose_order", arguments: { coin, side: "buy", size_usd: 20, reason: "A test from this page. Confirm it to see a paper order start, or reject it." } });
        const body = answer.body as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } } | null;
        const failed = body?.error?.message ?? (body?.result?.isError ? body.result.content?.[0]?.text : undefined) ?? (answer.status >= 400 ? `HTTP ${answer.status}` : undefined);
        if (failed) throw new Error(failed);
      }
      toast("Test proposal sent: $20, simulated money", "ok");
    } catch (error) {
      // the desk's refusal is written for the agent, with a code in front: a person gets the words
      const said = proposalRefusalSaid(error);
      if (said) toast(`Test proposal not sent: ${said}`, "error");
      else toastError("Test proposal not sent", error);
    } finally {
      setSending(false);
    }
  };
  return (
    <button type="button" className={`btn ${props.className ?? ""}`} disabled={sending || off !== null} data-proposals-test title={off ?? "Proposes one $20 order on the selected market, with simulated money, so you can see how a proposal looks and what the buttons do."} onClick={() => void send()}>
      Send a test proposal
    </button>
  );
}

/** Propose orders is off while a proposal waits: the switch stops new ones, the queue is as it was (mcp.rs, configure_all), and Confirm still sends. */
const WAITING_STAYS = "off: no new ones. What waits here can still be confirmed";

export function MayDo(props: { view: McpView | null; error: string; auto: AutoSends | null; /** proposals that wait for a person now: switching off takes none of them back */ waiting: number }) {
  const { view } = props;
  const facts = useConnectFacts(view);
  const [change, setChange] = useState("");
  if (!view || !facts)
    return (
      <PagePanel title="What it may do" flush={!props.error}>
        {props.error ? <ErrorLine message={props.error} /> : <Empty title="Reading the settings…" />}
      </PagePanel>
    );
  const configure = async (patch: { enabled?: boolean; read_only?: boolean }) => {
    setChange("");
    try {
      await configureMcp(patch);
    } catch (e) {
      setChange((e as Error).message);
    }
  };
  const words: ReactNode = !facts.mayPropose ? (props.waiting > 0 ? WAITING_STAYS : "off: it can only read") : props.auto ? <span className="text-amber">{autoWords(props.auto)}</span> : "each one waits here for your Confirm";
  return (
    <PagePanel title="What it may do" flush data={{ "data-kit-card": "connection" }}>
      <div data-mcp-panel data-mcp-enabled={view.enabled ? "1" : "0"}>
        <SwitchRow
          className="px-4 !py-3"
          noRule
          name="Read"
          note={facts.sandbox ? "prices, your positions, journal and costs; a simulator answers here" : facts.serving ? "prices, your positions, journal and costs" : "off: no assistant can reach this desk"}
          checked={facts.serving}
          disabled={!facts.canSwitchServer}
          onChange={(enabled) => void configure({ enabled })}
          label={`Read: ${facts.serving ? "On" : "Off"}`}
          title={facts.sandbox ? "not available in the browser sandbox: the server is a part of the desk (kerf.exe)" : "The MCP server of this desk. It answers on this computer only."}
          attrs={{ "data-mcp-switch": "enabled" }}
        />
        <SwitchRow
          className="px-4 !py-3"
          name="Propose orders"
          note={words}
          checked={facts.mayPropose}
          disabled={!facts.canSwitchPropose}
          onChange={(on) => void configure({ read_only: !on })}
          label={`Propose orders: ${facts.mayPropose ? "On" : "Off"}`}
          title={PROPOSE_SWITCH_TITLE}
          attrs={{ "data-connect-switch": "propose" }}
        />
        <div className="flex items-center gap-3 border-t border-line px-4 py-3 text-value text-fg-dim" data-ai-never>
          <span className="shrink-0 text-bid" aria-hidden="true">
            <Icon name="shield" size={16} />
          </span>
          It never gets your key. It can't withdraw.
        </div>
        {change && (
          <div className="px-4 pb-3">
            <ErrorLine message={change} />
          </div>
        )}
      </div>
    </PagePanel>
  );
}

/** The text for an assistant and the test of the way to this desk. */
export function ConnectPanel(props: { view: McpView; /** somebody is connected or has proposed: the page no longer begins with how to connect */ another: boolean; auto: AutoSends | null }) {
  const { view } = props;
  const facts = useConnectFacts(view) as ConnectFacts;
  // the text has this computer's paths in it: the panel shows the command line with file names only (owner 22.12), and the whole of it on a press
  const [shown, setShown] = useState(false);
  const [testing, setTesting] = useState(false);
  const [outcome, setOutcome] = useState<TestOutcome | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // a result is about the switches as they were: a switch pressed since leaves nothing to believe
  const key = `${facts.state}|${view.read_only}`;
  useEffect(() => setOutcome(null), [key]);
  const test = async () => {
    if (testing) return;
    setTesting(true);
    try {
      const result = await runConnectionTest((method, params) => sendMcp(facts.sandbox, (ids += 1), method, params));
      if (alive.current) setOutcome(result);
    } finally {
      if (alive.current) setTesting(false);
    }
  };
  return (
    <PagePanel title={props.another ? "Connect another" : "Check the connection"} data={{ "data-ai-connect": "" }}>
      <div className="grid grid-cols-1 gap-3 p-1">
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 text-value text-fg-dim">{props.another ? "Copy a text into your assistant's settings or chat." : "See the text before you copy it, or ask this desk what an assistant would ask it first."}</p>
          {props.another && <CopyText view={view} className="shrink-0" />}
        </div>
        {shown && (
          <div className="inset rounded-ctl p-2.5">
            <code className="block break-all text-read text-fg-dim" data-mcp-config-line>
              {stdioShort(view)}
            </code>
            <pre className="mono mt-2 max-h-[220px] overflow-auto whitespace-pre border-t border-line pt-2 text-read leading-relaxed text-fg-dim" data-mcp-config>
              {configText(view)}
            </pre>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn" aria-expanded={shown} data-mcp-show-config title="The text that Copy puts on the clipboard, with the paths of this computer" onClick={() => setShown(!shown)}>
            {shown ? "Hide the text" : "Show the text"}
          </button>
          <button
            type="button"
            className="btn"
            data-connect-test
            disabled={!facts.serving || testing}
            title={facts.serving ? "Asks this desk what an assistant would ask it first. It places nothing." : "Turn on Read first"}
            onClick={() => void test()}
          >
            {testing ? "Testing…" : "Test connection"}
          </button>
          {props.another && <TestProposal facts={facts} />}
        </div>
        {outcome?.ok && (
          <p className="text-read leading-snug text-bid" role="status" data-connect-result="ok">
            ✓ {plainResult(outcome, facts.mayPropose, props.auto !== null)}
          </p>
        )}
        {outcome && !outcome.ok && (
          <Notice tone="bad" role="alert" data={{ "data-connect-result": "fail", "data-connect-fail": outcome.kind }}>
            {outcome.words}
          </Notice>
        )}
        <div className="flex items-center gap-3 border-t border-line pt-3 text-read text-fg-faint" data-ai-or-bot>
          <span className="min-w-0 flex-1">An assistant proposes, you confirm. A program that trades by itself is a bot.</span>
          <button type="button" className="btn shrink-0" title="The Bots page: connect a program that trades by itself, inside its limits" onClick={() => enterDeskMode("bots")}>
            Open Bots
          </button>
        </div>
      </div>
    </PagePanel>
  );
}
