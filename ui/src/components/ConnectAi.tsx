// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect your AI (v1.2.3): one dialog that takes a newcomer from nothing to "an agent proposes, I confirm" in three steps.
//   1 Switch  MCP on or off, and "may propose orders" (Setup's Read-only, the other way round). The desk holds both; Setup changes the same two.
//   2 Copy    the ready block for a desktop assistant (stdio, with this desk's config path) and the HTTP form (URL and bearer token). The token is
//             shown as its first characters and fetched for the one Copy; it never reaches the page.
//   3 Check   Test connection: initialize and tools/list through the MCP Inspector's channel, then what an agent can and cannot do, in words.
// It opens from the Desk Health popover (the "Connect your AI" row), the command palette and Setup -> Feeds & MCP. The rules and words are
// src/connectAi.ts; the cards are Setup's (Block, Switch, CopyBlock), so the two places cannot drift apart.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { autoConfirmState, autoSends, autoWords } from "../proposals";
import { openSetupAt, useProposals } from "../proposalsStore";
import {
  CANNOT,
  CONNECT_INTRO,
  CONNECT_TITLE,
  PAPER_OFFER,
  PROPOSE_SWITCH_TITLE,
  SANDBOX_WORDS,
  TURN_ON_LABEL,
  TURN_ON_WORDS,
  PASTE_WORDS,
  STDIO_WHILE_OFF,
  VIEW_ONLY_WORDS,
  abilities,
  connectFacts,
  plainResult,
  proposeLine,
  runConnectionTest,
  serverLine,
  summaryLine,
  tokenLine,
  type ConnectFacts,
  type TestOutcome,
} from "../connectAi";
import { closeConnectAi, connectAiOpen, connectTestRequest, requestConnectTest } from "../connectAiStore";
import { cx } from "../format";
import { HTTP_COPY_HINT, configText, httpText, stdioShort } from "../mcp";
import { configureMcp, httpClipboardNow, useMcp } from "../mcpStore";
import { openBottomTab } from "../openPanel";
import { TAKE_CONTROL, TAKING_CONTROL } from "../sessions";
import { takeControl, useSessionRole, useStore } from "../store";
import { toastError } from "../toast";
import type { McpView } from "../types";
import { CopyBlock } from "./McpCopy";
import { sendMcp } from "./McpInspector";
import { openAgentScorecard } from "./Scorecard";
import { Block, Details, StateWord, Switch } from "./setup/shared";
import { EmptyState, ErrorLine, Modal } from "./ui";

/** What goes out by itself now (Auto-confirm in Paper), or null: the words of the panel are true with it on too. */
function useAutoSends() {
  const mode = useStore((s) => s.hello?.exec_mode);
  return autoSends(useProposals(0).feed, mode);
}

/** The heading of one of the three steps. */
function Step(props: { n: number; name: string; id: string; children: ReactNode }) {
  return (
    <section aria-label={`Step ${props.n}: ${props.name}`} data-connect-step={props.id} className="space-y-2">
      <h3 className="flex items-center gap-2 font-sans text-read font-semibold text-fg-strong">
        <span className="num flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-line-strong text-read text-fg-dim" aria-hidden="true">
          {props.n}
        </span>
        {props.name}
      </h3>
      <div className="space-y-2">{props.children}</div>
    </section>
  );
}

/** The one button that ends a view-only window: this window becomes the one that may change things (the desk tells every window). */
function TakeControl() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn shrink-0 px-2.5 text-read"
      data-connect-take-control
      disabled={busy}
      title="Make this window the one that trades and changes settings; the other KERF window becomes view-only"
      onClick={() => {
        setBusy(true);
        takeControl()
          .catch((error) => toastError("Control not taken", error))
          .finally(() => setBusy(false));
      }}
    >
      {busy ? TAKING_CONTROL : TAKE_CONTROL}
    </button>
  );
}

function Banner(props: { children: ReactNode; name: string; tone?: "amber" | "quiet" }) {
  return (
    <div className={cx("rounded-ctl border px-3 py-2 text-read", props.tone === "quiet" ? "border-line-strong bg-input text-fg-dim" : "border-amber/40 bg-amber/10 font-semibold text-amber")} data-connect-banner={props.name}>
      {props.children}
    </div>
  );
}

/** Step 1: the two switches. Both are the desk's (`POST /api/mcp/config`); a pressed one is the state of Setup too. */
function SwitchStep(props: { view: McpView; facts: ConnectFacts }) {
  const { view, facts } = props;
  const [change, setChange] = useState("");
  const [turning, setTurning] = useState(false);
  const sends = useAutoSends();
  // the combined button exists on a PAPER desk that has everything off; a LIVE desk keeps the two explicit switches and nothing else
  const paper = useStore((s) => s.hello?.exec_mode === "paper");
  const configure = async (patch: { enabled?: boolean; read_only?: boolean }): Promise<boolean> => {
    setChange("");
    try {
      await configureMcp(patch);
      return true;
    } catch (e) {
      setChange((e as Error).message);
      return false;
    }
  };
  const turnOn = async () => {
    setTurning(true);
    if (await configure({ enabled: true, read_only: false })) requestConnectTest();
    setTurning(false);
  };
  return (
    <Step n={1} name="Switch" id="switch">
      {paper && facts.state === "off" && !facts.sandbox && (
        <div className="flex items-center gap-3 rounded-ctl border border-line-strong bg-input px-3 py-2" data-connect-turn-on-row>
          <p className="min-w-0 flex-1 text-read text-fg-dim">{TURN_ON_WORDS}</p>
          <button type="button" className="btn btn-lime shrink-0 px-4" data-connect-turn-on disabled={turning} onClick={() => void turnOn()}>
            {turning ? "Turning on…" : TURN_ON_LABEL}
          </button>
        </div>
      )}
      <Block
        row="connect-server"
        title="MCP server"
        hint={<>{serverLine(facts)}</> /* whole: who can reach the desk is not a detail (LEDGER 17) */}
        data={{ "connect-switch": "enabled" }}
        aside={
          <>
            {facts.sandbox ? <StateWord on={false} warn>Sandbox</StateWord> : <StateWord on={facts.serving} />}
            <Switch
              checked={view.enabled}
              disabled={!facts.canSwitchServer}
              onChange={(enabled) => void configure({ enabled })}
              label={`MCP server: ${view.enabled ? "On" : "Off"}`}
              title={facts.sandbox ? "not available in the browser sandbox" : undefined}
            />
          </>
        }
      >
        <ErrorLine message={change} />
      </Block>
      <Block
        row="connect-propose"
        title="May propose orders"
        hint={facts.mayPropose && sends ? autoWords(sends) : proposeLine(facts.mayPropose)}
        data={{ "connect-switch": "propose" }}
        aside={
          <>
            <StateWord on={facts.mayPropose} />
            <Switch
              checked={facts.mayPropose}
              disabled={!facts.canSwitchPropose}
              onChange={(on) => void configure({ read_only: !on })}
              label={`May propose orders: ${facts.mayPropose ? "On" : "Off"}`}
              title={PROPOSE_SWITCH_TITLE}
            />
          </>
        }
      />
    </Step>
  );
}

/** Step 2: the two blocks to copy and what the token is. The same cards as Setup's. */
function CopyStep(props: { view: McpView; facts: ConnectFacts }) {
  const { view, facts } = props;
  const noToken = facts.sandbox ? "No token in the sandbox" : !facts.tokenMade ? "No token yet: switch MCP on in step 1" : undefined;
  return (
    <Step n={2} name="Copy" id="copy">
      <p className="text-read leading-snug text-fg-dim" data-connect-where>
        {PASTE_WORDS}
      </p>
      <CopyBlock scope="connect" id="stdio" title="Desktop assistant (stdio)" hint={stdioShort(view)} text={configText(view)} onCopy={async () => configText(view)} />
      <Details id="connect-http" label="My assistant uses HTTP instead" className="space-y-1">
        <CopyBlock scope="connect" id="http" title="HTTP" hint={HTTP_COPY_HINT} text={httpText(view)} onCopy={() => httpClipboardNow(view)} disabled={noToken} />
      </Details>
      <p className="text-read leading-snug text-fg-faint" data-connect-token>
        {tokenLine(view, facts.sandbox)}
        {!facts.serving && ` ${STDIO_WHILE_OFF}`}
      </p>
    </Step>
  );
}

let ids = 0;

/** Step 3: the test and what it found. */
function CheckStep(props: { view: McpView; facts: ConnectFacts }) {
  const { view, facts } = props;
  const sends = useAutoSends();
  const [running, setRunning] = useState(false);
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
  const run = async () => {
    if (running) return;
    setRunning(true);
    try {
      const result = await runConnectionTest((method, params) => sendMcp(facts.sandbox, (ids += 1), method, params));
      if (alive.current) setOutcome(result);
    } finally {
      if (alive.current) setRunning(false);
    }
  };
  // "Turn on" asks for one test once MCP is on: it runs by itself, once, while this panel is open
  const asked = connectTestRequest.use();
  const handled = useRef(asked);
  const latestRun = useRef(run);
  latestRun.current = run;
  useEffect(() => {
    if (asked === handled.current || !facts.serving) return;
    handled.current = asked;
    void latestRun.current();
  }, [asked, facts.serving]);
  const hint = !facts.serving ? "Switch MCP on first: the test calls the same endpoint an assistant does." : facts.sandbox ? "Answered by the simulator in this browser, as the Inspector's calls are. It runs no tool." : "Calls initialize and tools/list on this desk's MCP server, as an assistant does. It runs no tool.";
  const can = outcome?.ok ? abilities(outcome.tools, { mayPropose: facts.mayPropose, backtestFlag: view.backtest_flag }) : null;
  return (
    <Step n={3} name="Check" id="check">
      <Block
        row="connect-test"
        title="Test connection"
        hint={<>{hint}</> /* whole: "It runs no tool" is what a person asks before pressing */}
        aside={
          <button type="button" className="btn btn-strong" data-connect-test disabled={!facts.serving || running} title={facts.serving ? "Run initialize and tools/list through the Inspector's channel" : "Switch MCP on first"} onClick={() => void run()}>
            {running ? "Testing…" : "Test connection"}
          </button>
        }
      >
        {outcome && !outcome.ok && (
          <div className="break-words rounded-ctl border border-ask/40 bg-ask/10 px-3 py-2 text-read text-ask" role="alert" data-connect-result="fail" data-connect-fail={outcome.kind}>
            {outcome.words}
          </div>
        )}
        {outcome?.ok && can && (
          <div className="space-y-2.5" role="status" data-connect-result="ok">
            <p className="font-semibold text-fg-strong" data-connect-plain>
              {plainResult(outcome, facts.mayPropose, sends !== null)}
            </p>
            <p className="text-fg-dim" data-connect-summary>
              {summaryLine(outcome)}
            </p>
            {facts.sandbox && (
              <p className="text-amber" data-connect-simulated>
                Answered by the simulator in this browser sandbox: no real server is behind it.
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div data-connect-can>
                <div className="label mb-1">An agent can</div>
                <ul className="list-disc space-y-1 pl-4 text-fg">
                  {can.can.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                {can.notNow.length > 0 && (
                  <ul className="mt-1.5 list-disc space-y-1 pl-4 text-fg-dim" data-connect-not-now>
                    {can.notNow.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div data-connect-cannot>
                <div className="label mb-1">An agent cannot</div>
                <ul className="list-disc space-y-1 pl-4 text-fg">
                  {CANNOT.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}
      </Block>
    </Step>
  );
}

/** The paper offer and the link to the switch it speaks of: the switch itself stays in Setup, in one place. */
function PaperOffer(props: { onAuto: () => void }) {
  const hello = useStore((s) => s.hello);
  const view = useProposals(0);
  const auto = autoConfirmState(view.feed, hello?.exec_mode);
  return (
    <div className="space-y-1.5 rounded-ctl border border-line-strong bg-input px-3 py-2" data-connect-paper data-locked={auto.locked ? "1" : "0"} data-on={auto.on ? "1" : "0"}>
      <p className="text-read text-fg">{PAPER_OFFER}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="min-w-0 flex-1 text-read text-fg-dim" data-connect-auto-note>
          {auto.note}
        </span>
        <button type="button" className="btn shrink-0 px-2.5 text-read" data-connect-auto title="Open Setup on the Auto-confirm in Paper switch (Paper only: a Live desk never confirms by itself)" onClick={props.onAuto}>
          Auto-confirm in Paper
        </button>
      </div>
    </div>
  );
}

function ConnectAiPanel(props: { onClose: () => void; leaveSetup?: () => void }) {
  const { view, error } = useMcp();
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const viewOnly = useSessionRole() === "view-only";
  const facts = view ? connectFacts(view, { sandbox, viewOnly }) : null;
  // a link that leaves the panel for a place of the desk also leaves the Setup it may have been opened from
  const leave = (go: () => void) => () => {
    props.onClose();
    props.leaveSetup?.();
    go();
  };
  return (
    <Modal
      title={CONNECT_TITLE}
      onClose={props.onClose}
      width={640}
      data={{ "connect-ai": "", "connect-state": facts?.state ?? "loading" }}
      footer={
        <>
          <button type="button" className="btn" data-connect-scorecard title="What each AI agent's proposals did: counts, time to decide, P&L after fees" onClick={leave(openAgentScorecard)}>
            Agent scorecard
          </button>
          <button type="button" className="btn btn-strong" data-connect-proposals title="The PROPOSALS tab: what an agent asked for, waiting for you, and what became of it" onClick={leave(() => openBottomTab("proposals"))}>
            Open proposals
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-read text-fg" data-connect-intro>
          {CONNECT_INTRO}
        </p>
        {sandbox && <Banner name="sandbox">{SANDBOX_WORDS}</Banner>}
        {viewOnly && (
          <Banner name="view-only" tone="quiet">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="min-w-0 flex-1">{VIEW_ONLY_WORDS}</span>
              <TakeControl />
            </div>
          </Banner>
        )}
        {!view || !facts ? (
          error ? (
            <ErrorLine message={error} />
          ) : (
            <EmptyState name="connect-loading" title="Reading the MCP settings…" />
          )
        ) : (
          <>
            <SwitchStep view={view} facts={facts} />
            <CopyStep view={view} facts={facts} />
            <CheckStep view={view} facts={facts} />
            {/* Setup is where the switch lives: it opens (or stays open) on its card, and this panel steps aside */}
            <PaperOffer
              onAuto={() => {
                props.onClose();
                openSetupAt("feeds", "agent-proposals");
              }}
            />
          </>
        )}
      </div>
    </Modal>
  );
}

/**
 * Where the panel is drawn: once, on the desk page. When it closes with the focus nowhere (it was opened from a popover or the palette, which are
 * gone by then), the focus goes to the Desk Health button, the entry's home; a dialog opened from Setup gives it back to Setup's own button.
 */
export function ConnectAiHost(props: { leaveSetup?: () => void }) {
  const open = connectAiOpen.use();
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !open) {
      // after the dialog's own cleanup has given the focus back to what had it
      const frame = requestAnimationFrame(() => {
        const at = document.activeElement;
        if (at === null || at === document.body) document.querySelector<HTMLElement>("[data-desk-health]")?.focus();
      });
      was.current = false;
      return () => cancelAnimationFrame(frame);
    }
    was.current = open;
    return undefined;
  }, [open]);
  return open ? <ConnectAiPanel onClose={closeConnectAi} leaveSetup={props.leaveSetup} /> : null;
}
