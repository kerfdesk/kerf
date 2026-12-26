// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The page AI ASSISTANT of AUTOMATION (v1.3.1, look-131/simple/simple-ai): what waits for the person first (the order, the assistant's own words, Confirm and
// Reject), then how its ideas did; what was decided before and the part for developers are folded. At the right: what it may do, the limits, the text to
// connect one. With nobody connected and nothing proposed the page begins with that. An assistant only proposes: a person confirms each one, unless
// that person turned Auto-confirm on (Paper only), and then the page says in amber what goes out by itself and up to how much. The rules are
// src/proposals.ts; the buttons are the notice's own (src/proposalsStore.ts), so a key and a click do the same thing in both places.
//
// What the desk does not have and the page does not draw: Edit size (a proposal's size is the agent's), a take-profit price, the check of a
// price against the mark, a market allow-list, and the result of a proposal an hour later.

import { useState } from "react";
import { deskClock, deskTimeHead, useDeskZone } from "../../deskTime";
import { cx, fmtPx, fmtSizeUsd } from "../../format";
import { useBindings } from "../../hotkeyBindings";
import { readLooks } from "../../lookProposals";
import { configureMcp, useMcp } from "../../mcpStore";
import {
  NO_FILTER,
  READ_FIRST,
  autoSends,
  autoWords,
  STATUS_CHOICES,
  becameOf,
  confirmBlock,
  confirmKeyState,
  confirmLabel,
  countdownOf,
  decisionTime,
  estimateTitle,
  estimateWords,
  filterHistory,
  isArmed,
  keysOffNote,
  methodWords,
  reasonView,
  sourceChoices,
  sourceName,
  urgencyWords,
  type HistoryFilter,
} from "../../proposals";
import {
  confirmProposal,
  contextFor,
  openSetupAt,
  rejectProposal,
  showWhatItBecame,
  toggleReason,
  useHistory,
  useProposals,
  type ProposalView,
} from "../../proposalsStore";
import { heldKey, secondOfDouble } from "../../pressGuard";
import { useStore } from "../../store";
import { toastError } from "../../toast";
import type { McpView, Proposal, ProposalsFeed } from "../../types";
import { AgentsBody } from "../AgentScorecard";
import { LookSection } from "../LookProposals";
import { toneClass } from "../ProposalsParts";
import { Select } from "../Select";
import { openAgentScorecard } from "../Scorecard";
import { DataTable, type Column, type Tone } from "../kit";
import { DEVELOPERS_FOLD } from "../../openPanel";
import { lastSeenText, toolsSummary } from "../../mcp";
import { TURN_ON_LABEL } from "../../connectAi";
import { INSPECTOR_CLIENT } from "../../mcpInspector";
import { Fold } from "../page/fold";
import { Empty, Notice, PagePanel, State } from "../page/parts";
import { Icon } from "../Rows";
import { ConnectPanel, CopyText, MayDo, TestProposal, useConnectFacts } from "./ConnectionCard";
import { McpPage } from "./McpPage";
import { BarRight } from "./frame";
import { ProposalsSettings } from "../ProposalsSettings";
import {
  earlierWeek,
  outcomeWord,
  proposalChecks,
  quantityText,
  riskUsd,
  type ProposalCheck,
} from "./words";

const SHOWN = 10;

/** The agent's words, as text and nothing else, in the size the layout gives them; "more" opens the rest. */
function AgentReason(props: {
  id: string;
  text: string | undefined;
  open: boolean;
}) {
  const view = reasonView(props.text);
  if (!view.full)
    return (
      <p className="text-value text-fg-faint">The agent gave no reason.</p>
    );
  return (
    <p
      className="break-words text-value leading-relaxed text-fg-dim"
      dir="auto"
      data-proposal-reason
      data-open={props.open ? "1" : "0"}
      title={!props.open ? view.full : undefined}
    >
      <span className="whitespace-pre-line">
        {props.open ? view.full : view.short}
      </span>
      {view.more && (
        <button
          type="button"
          className="link-btn ml-1.5"
          aria-expanded={props.open}
          data-proposal-more
          onClick={() => toggleReason(props.id)}
        >
          {props.open ? "Less" : "More"}
        </button>
      )}
    </p>
  );
}

function CheckLine(props: { check: ProposalCheck }) {
  const { check } = props;
  return (
    <div
      className="flex items-start gap-2 border-t border-line py-[5px] text-value text-fg-dim"
      data-proposal-check={check.tone}
    >
      {check.tone === "ok" ? (
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          aria-hidden="true"
          className="mt-px shrink-0 text-bid"
        >
          <path
            d="M2 7.5L5.5 11L12 3.5"
            stroke="currentColor"
            strokeWidth="1.8"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <span
          className={cx(
            "mono mt-px w-3.5 shrink-0 text-center text-value font-semibold",
            check.tone === "warn" ? "bv-ink-amber" : "bv-ink-dim",
          )}
          aria-hidden="true"
        >
          {check.tone === "warn" ? "!" : "·"}
        </span>
      )}
      <span className={cx("min-w-0", check.tone === "warn" && "bv-ink-amber")}>
        {check.text}
      </span>
    </div>
  );
}

/** Confirm and Reject for the card: the same two buttons as the notice's, with the same keys, the same reasons and the same double press. */
function Decide(props: {
  p: Proposal;
  view: ProposalView;
  block: string | null;
  /** the first of what waits: its Confirm is the page's one lime button */
  first: boolean;
}) {
  const { p, view, block } = props;
  const bindings = useBindings();
  const execOn = useStore((s) => s.execHotkeys);
  const busy = view.busy.includes(p.id);
  const fresh = block === READ_FIRST;
  const armed = isArmed(view.armed, p.id, Date.now());
  const confirmKey = confirmKeyState(bindings.proposal_confirm ?? "", execOn);
  const rejectKey = bindings.proposal_reject ?? "";
  const keyed = (words: string, key: string) =>
    key ? `${words} (${key})` : words;
  const shortcut = (key: string) =>
    key ? key.replace(/\bCtrl\b/g, "Control") : undefined;
  const note = view.notes[p.id];
  return (
    <div className="pg-decide">
      <div className="flex gap-2">
        <button
          type="button"
          className="btn btn-lg px-4 text-value"
          disabled={busy || fresh}
          data-proposal-reject
          data-fresh={fresh || undefined}
          aria-label="Reject proposal"
          aria-keyshortcuts={shortcut(rejectKey)}
          title={keyed("Reject: nothing is sent", rejectKey)}
          onClick={() => rejectProposal(p.id)}
        >
          Reject
        </button>
        <button
          type="button"
          className={cx(
            "btn btn-lg min-w-[118px] flex-1 px-4 text-value",
            props.first && "btn-lime",
            armed && "!border-amber !bg-amber !text-ink-950",
          )}
          disabled={block !== null || busy}
          data-proposal-confirm
          data-armed={armed ? "1" : "0"}
          aria-label={
            armed
              ? `Press again to confirm ${confirmLabel(p, true, false)}`
              : "Confirm proposal"
          }
          aria-keyshortcuts={
            confirmKey.live ? shortcut(confirmKey.shown) : undefined
          }
          title={
            block ??
            keyed(
              armed
                ? "Press again within 3 seconds to confirm"
                : p.needs_double_confirm
                  ? "This size needs two presses: the first one arms it"
                  : "Confirm: the desk starts this order",
              confirmKey.live ? confirmKey.shown : "",
            )
          }
          // a key held down is its first press, and the second click of a double is never the second decision
          onKeyDown={(event) => heldKey(event) && event.preventDefault()}
          onClick={(event) => !secondOfDouble(event, false) && confirmProposal(p.id, "mouse")}
        >
          {confirmLabel(p, armed, busy)}
        </button>
      </div>
      {block && !fresh && (
        <Notice className="mt-2" data={{ "data-proposal-block": "" }}>
          {block}
        </Notice>
      )}
      {note && (
        <p
          className={cx("mt-2 text-read leading-snug", toneClass(note.tone))}
          data-proposal-note
          role="status"
        >
          {note.text}
        </p>
      )}
    </div>
  );
}

/** "Buy 0.0008 BTC, $48.00, limit at 59,940": the order as a person says it. */
function OrderLine(props: { p: Proposal; qty: string | null }) {
  const { p, qty } = props;
  const market = p.name || p.coin;
  return (
    <p className="text-title font-semibold text-fg">
      <span
        className={p.side === "buy" ? "text-bid" : "text-ask"}
        data-proposal-side
      >
        {p.side === "buy" ? "Buy" : "Sell"}
      </span>{" "}
      <span className="num">
        {qty ? `${qty} ${market}, ${fmtSizeUsd(p.size_usd)}` : `${market}, ${fmtSizeUsd(p.size_usd)}`}
        {p.method === "limit" && p.limit_px != null
          ? `, limit at ${fmtPx(p.limit_px)}`
          : `, ${methodWords(p)}`}
      </span>
    </p>
  );
}

function Waiting(props: {
  p: Proposal;
  view: ProposalView;
  feed: ProposalsFeed;
  first: boolean;
}) {
  const { p, view, feed } = props;
  const [details, setDetails] = useState(false);
  const left = countdownOf(p, view.now);
  const context = contextFor(p);
  const block = confirmBlock(p, { ...context, now: view.now });
  const checks = proposalChecks(p, feed, context.stale);
  const warned = checks.filter((check) => check.tone === "warn");
  const mid = p.mid_at_proposal ?? p.estimate?.mid;
  const qty = quantityText(p.size_usd, mid);
  const risk = riskUsd({ ...p, mid_at_proposal: mid });
  const urgency = urgencyWords(p);
  const limited =
    (feed.settings?.max_usd_per_proposal ?? 0) > 0 ||
    (feed.settings?.max_usd_per_hour ?? 0) > 0;
  const facts = [
    p.stop_px != null ? `stop ${fmtPx(p.stop_px)}` : "no stop",
    warned.length === 0 && limited && "within your limits",
    p.mode === "live" ? "real money" : "simulated money",
  ].filter(Boolean);
  return (
    <div
      className="pg-waiting"
      data-proposal-row={p.id}
      data-proposal-next={props.first ? "1" : undefined}
      data-side={p.side}
    >
      <div className="min-w-0 flex-1">
        <OrderLine p={p} qty={qty} />
        <div className="mt-1">
          <AgentReason
            id={p.id}
            text={p.reason}
            open={view.open.includes(p.id)}
          />
        </div>
        <p className="mt-1 text-read text-fg-faint">
          <bdi title={sourceName(p)}>{p.client || sourceName(p)}</bdi> ·{" "}
          {facts.join(" · ")} ·{" "}
          <span
            className={cx("num", left.expired ? "text-ask" : left.fraction < 0.25 && "text-amber")}
            data-proposal-left
          >
            {left.expired ? "expired" : `${left.text} left`}
          </span>
        </p>
        {urgency && (
          <p
            className="mt-1 text-read text-amber"
            data-proposal-urgency
          >
            {urgency}
          </p>
        )}
        {warned.map((check) => (
          <p key={check.text} className="mt-1 text-read text-amber" data-proposal-warning>
            {check.text}
          </p>
        ))}
        <button
          type="button"
          className="btn btn-sm mt-2"
          aria-expanded={details}
          data-proposal-details
          title="What the desk checked before it reached you, the fees and what is at risk"
          onClick={() => setDetails(!details)}
        >
          {details ? "Hide the details" : "Details"}
        </button>
        {details && (
          <div className="mt-2 max-w-[560px]" data-proposal-checks>
            <p
              className="num pb-1 text-read text-fg-dim"
              title={estimateTitle(p)}
              data-proposal-estimate
            >
              {estimateWords(p)}
              {risk !== null && ` · at risk to the stop ≈ ${fmtSizeUsd(risk)}`}
            </p>
            {checks.map((check, i) => (
              <CheckLine key={i} check={check} />
            ))}
          </div>
        )}
      </div>
      <Decide p={p} view={view} block={block} first={props.first} />
    </div>
  );
}

/** Why the Confirm key does nothing now, with the way to turn it on: once under what waits, not on every card. */
function KeysNote() {
  const bindings = useBindings();
  const execOn = useStore((s) => s.execHotkeys);
  if (confirmKeyState(bindings.proposal_confirm ?? "", execOn).live) return null;
  return (
    <div className="flex items-center gap-2 border-t border-line px-4 py-2 text-read text-fg-faint">
      <span className="min-w-0 flex-1" data-proposal-keys-off>
        {keysOffNote(bindings.proposal_confirm ?? "", execOn)}
      </span>
      <button
        type="button"
        className="btn btn-sm shrink-0"
        title="Open Setup on the Execution hotkeys switch"
        onClick={() => openSetupAt("risk", "exec-hotkeys")}
      >
        Open Setup
      </button>
    </div>
  );
}

/** What waits, or that nothing does. The words in the head are true with Auto-confirm on too. */
function WaitingPanel(props: { feed: ProposalsFeed; view: ProposalView; sends: ReturnType<typeof autoSends> }) {
  const { feed, view, sends } = props;
  const some = feed.pending.length > 0;
  return (
    <PagePanel
      title="Waiting for you"
      sub={sends ? undefined : "nothing is sent until you press Confirm"}
      flush
      data={{ "data-kit-card": "waiting", ...(some ? {} : { "data-proposals-none": "" }) }}
    >
      {sends && (
        <Notice className="m-3" data={{ "data-ai-auto": "" }}>
          {autoWords(sends)}
        </Notice>
      )}
      {some ? (
        <div data-proposals-pending>
          {feed.pending.map((p, index) => (
            <Waiting
              key={p.id}
              p={p}
              view={view}
              feed={feed}
              first={index === 0}
            />
          ))}
          <KeysNote />
        </div>
      ) : (
        <p className="px-4 py-5 text-value text-fg-dim">
          {sends
            ? "Nothing waits: what your assistant proposes goes out by itself."
            : "Nothing is waiting. What your assistant or a strategy proposes shows here."}
        </p>
      )}
    </PagePanel>
  );
}

const CAN: readonly { icon: "eye" | "bell" | "shield"; name: string; what: string }[] = [
  { icon: "eye", name: "It reads", what: "Prices, your positions, your journal and what you pay" },
  { icon: "bell", name: "It proposes", what: "An order with a size, a stop and its reason, shown to you here" },
  { icon: "shield", name: "It never gets your key", what: "It can't withdraw, and it can't confirm its own order" },
];

/** Nobody is connected and nothing was proposed: what an assistant can do here, and the two things to press. */
function First(props: { mcp: McpView; sends: ReturnType<typeof autoSends> }) {
  const facts = useConnectFacts(props.mcp);
  const [turning, setTurning] = useState(false);
  const live = useStore((s) => s.hello?.exec_mode === "live");
  if (!facts) return null;
  const off = !facts.serving || !facts.mayPropose;
  const turnOn = async () => {
    setTurning(true);
    try {
      await configureMcp(facts.sandbox ? { read_only: false } : { enabled: true, read_only: false });
    } catch (error) {
      toastError("Not turned on", error);
    } finally {
      setTurning(false);
    }
  };
  return (
    <section className="pg-panel" aria-label="Connect an AI assistant" data-ai-first data-proposals-none>
      <div className="pg-body bv-scroll">
        <div className="pg-start">
          <h2 className="pg-start-title">Let your AI assistant propose orders</h2>
          <p className="mt-1 text-title text-fg-faint">
            {props.sends ? <span className="text-amber">{autoWords(props.sends)}</span> : "You see each one here and press Confirm or Reject. Nothing is sent before that."}
          </p>
          <ul className="mt-6 grid gap-4">
            {CAN.map((line) => (
              <li key={line.name} className="flex items-center gap-3.5">
                <span className="pg-start-icon shrink-0">
                  <Icon name={line.icon} size={16} />
                </span>
                <span className="min-w-0">
                  <span className="block text-title font-semibold text-fg">{line.name}</span>
                  <span className="block text-value text-fg-dim">{line.what}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-7 flex flex-wrap items-center gap-2.5">
            {off && !live && (
              <button type="button" className="btn btn-lime btn-lg px-4 text-value" disabled={turning} data-ai-turn-on title="Turns on Read and Propose orders, on this computer only" onClick={() => void turnOn()}>
                {turning ? "Turning on…" : TURN_ON_LABEL}
              </button>
            )}
            <CopyText view={props.mcp} lime={!off || live} className="btn-lg px-4 text-value" />
            <TestProposal facts={facts} className="btn-lg px-4 text-value" />
          </div>
          <p className="mt-3 max-w-[560px] text-value text-fg-faint">
            {off
              ? live
                ? "This desk is Live. Turn on Read and Propose orders at the right yourself, then paste the text into your assistant's settings."
                : "Turn it on, then paste the text into your assistant's settings or chat."
              : "Paste the text into your assistant's settings or chat, then ask it for a trade idea."}
          </p>
        </div>
      </div>
    </section>
  );
}

/** The tone of an outcome as a state's dot. */
const STATE_OF: Partial<Record<Tone, "live" | "ok" | "wait" | "bad">> = {
  live: "live",
  ok: "ok",
  warn: "wait",
  bad: "bad",
};

function Earlier(props: {
  history: ReturnType<typeof useHistory>;
  view: ProposalView;
}) {
  const { history, view } = props;
  const [filter, setFilter] = useState<HistoryFilter>(NO_FILTER);
  const [all, setAll] = useState(false);
  const rows = filterHistory(history.rows, filter);
  const shown = all ? rows : rows.slice(0, SHOWN);
  const columns: Column<Proposal>[] = [
    {
      key: "t",
      head: deskTimeHead(),
      left: true,
      cell: (p) => (
        <span
          className="text-fg-faint"
          data-proposal-history={p.id}
          data-status={p.status}
          data-side={p.side}
        >
          {deskClock(p.created_ms)}
        </span>
      ),
    },
    {
      key: "from",
      head: "From",
      left: true,
      cell: (p) => (
        <span
          className="block max-w-[170px] truncate text-fg-dim"
          title={sourceName(p)}
        >
          <bdi>{sourceName(p)}</bdi>
        </span>
      ),
    },
    {
      key: "order",
      head: "Order",
      left: true,
      cell: (p) => (
        <span>
          <span className={p.side === "buy" ? "bv-ink-lime" : "bv-ink-sky"}>
            {p.side}
          </span>{" "}
          {p.name || p.coin} {fmtSizeUsd(p.size_usd)} · {methodWords(p)}
        </span>
      ),
    },
    {
      key: "outcome",
      head: "Outcome",
      left: true,
      cell: (p) => {
        const out = outcomeWord(p.status);
        const became = becameOf(p);
        const took = decisionTime(p);
        const target =
          p.status === "executed" &&
          (p.execution?.task_id != null || p.execution?.cloid);
        const note = [
          became,
          took && `took ${took}`,
          p.decided_by === "auto_paper" && "auto",
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <span className="flex items-center gap-2">
            <span data-proposal-status={p.status}>
              <State tone={STATE_OF[out.tone] ?? "off"}>{out.word}</State>
            </span>
            {target ? (
              <button
                type="button"
                className="link-btn !my-0 max-w-[260px] truncate"
                data-proposal-show
                title="Show it"
                onClick={() => showWhatItBecame(p)}
              >
                {note}
              </button>
            ) : (
              <span
                className="max-w-[260px] truncate font-sans text-read text-fg-faint"
                title={note}
              >
                {note}
              </span>
            )}
          </span>
        );
      },
    },
  ];
  return (
    <Fold
      id="ai-earlier"
      title="Earlier proposals"
      summary={<span data-proposals-history-count={history.rows.length}>{earlierWeek(history.rows, view.now)}</span>}
      flush
      data={{ "data-kit-card": "earlier", "data-proposals-history": "" }}
    >
      {history.rows.length > 0 && (
        <div className="pg-tools">
          <Select
            size="sm"
            className="!w-[calc(150px+9*var(--k-fs-step))] !max-w-full"
            label="Show the proposals of one agent or strategy"
            title="Filter the decided proposals by agent or strategy"
            value={filter.source}
            data={{ "proposals-filter": "source" }}
            options={sourceChoices(history.rows)}
            onChange={(source) => setFilter({ ...filter, source })}
          />
          <Select
            size="sm"
            className="!w-[calc(130px+9*var(--k-fs-step))] !max-w-full"
            label="Show the proposals with one outcome"
            title="Filter the decided proposals by outcome"
            value={filter.status}
            data={{ "proposals-filter": "status" }}
            options={STATUS_CHOICES}
            onChange={(status) => setFilter({ ...filter, status })}
          />
          <span className="flex-1" />
          <button
            type="button"
            className="btn btn-sm"
            data-proposals-scorecard
            title="How each agent's proposals did: counts, time to decide, P&L after fees, and what the rejected ones would have made"
            onClick={openAgentScorecard}
          >
            Agent scorecard
          </button>
        </div>
      )}
      {history.rows.length === 0 ? (
        <Empty title="Nothing has been decided yet">
          What you confirm, reject or let expire is listed here.
        </Empty>
      ) : rows.length === 0 ? (
        <div className="flex flex-1" data-proposals-no-match>
          <Empty title="No proposal matches this filter">
            Choose another agent or outcome.
          </Empty>
        </div>
      ) : (
        <div data-proposals-history-table>
          <DataTable
            label="Earlier proposals"
            rows={shown}
            rowKey={(p) => p.id}
            columns={columns}
            minWidth={620}
          />
          {rows.length > shown.length && (
            <div className="border-t border-line px-3 py-2">
              <button
                type="button"
                className="btn btn-sm"
                data-proposals-all
                onClick={() => setAll(true)}
              >
                Show all {rows.length}
              </button>
            </div>
          )}
        </div>
      )}
    </Fold>
  );
}

/** The assistants that have called this desk: its own Inspector and connection test are not one. */
const assistantsOf = (mcp: McpView) => mcp.clients.filter((client) => client.name !== INSPECTOR_CLIENT.name);

/** Who is connected, at the right end of the row of pages. One that has been silent for a while is not said to be there. */
function Who(props: { mcp: McpView; now: number; /** nothing was ever proposed here */ first: boolean }) {
  const clients = assistantsOf(props.mcp).sort((a, b) => b.last_ms - a.last_ms);
  const last = clients[0];
  if (!last) return <State data={{ "data-mcp-clients-count": 0 }}>{props.first ? "No assistant yet" : "No assistant connected now"}</State>;
  const here = props.now - last.last_ms < 600_000;
  return (
    <State tone={here ? "ok" : "off"} title={clients.map((client) => `${client.name}: last call ${lastSeenText(client.last_ms, props.now)}`).join("\n")} data={{ "data-mcp-clients-count": clients.length }}>
      {here ? `${last.name} is connected` : `${last.name} called ${lastSeenText(last.last_ms, props.now)}`}
      {clients.length > 1 && `, ${clients.length - 1} more`}
    </State>
  );
}

export function AgentPage() {
  useDeskZone();
  const view = useProposals();
  const history = useHistory();
  const { view: mcp, error } = useMcp();
  const hello = useStore((s) => s.hello);
  const sandbox = hello?.sandbox === true;
  const feed = view.feed;
  const sends = autoSends(feed, hello?.exec_mode);
  const looks = feed ? readLooks(feed.looks) : null;
  const looksWait = looks?.pending.length ?? 0;
  const looksDone = looks?.finished.length ?? 0;
  const alone =
    mcp !== null &&
    assistantsOf(mcp).length === 0 &&
    feed !== null &&
    feed.pending.length === 0 &&
    history.rows.length === 0 &&
    looksWait + looksDone === 0;
  return (
    <div className="flex flex-col" data-proposals-tab data-pending={feed?.pending.length ?? 0}>
      <BarRight>{mcp && <Who mcp={mcp} now={view.now} first={alone} />}</BarRight>
      <div className="pg-cols grid grid-cols-[minmax(0,1fr)_410px] items-start gap-1.5 max-[1100px]:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-1.5">
          {!feed ? (
            <PagePanel
              title="Waiting for you"
              flush
              data={{
                "data-kit-card": "waiting",
                "data-proposals-unavailable": "",
              }}
            >
              <Empty title="This desk has no proposal queue">
                It is older than agent proposals. Update KERF to let an agent
                propose orders.
              </Empty>
            </PagePanel>
          ) : alone && mcp ? (
            <First mcp={mcp} sends={sends} />
          ) : (
            <>
              <WaitingPanel feed={feed} view={view} sends={sends} />
              {looksWait > 0 && (
                <PagePanel
                  title="Themes and layouts"
                  sub="look at it first, then apply or reject it"
                  flush
                  data={{ "data-kit-card": "looks" }}
                >
                  <LookSection />
                </PagePanel>
              )}
              <AgentsBody />
              <Earlier history={history} view={view} />
              {looksWait === 0 && looksDone > 0 && (
                <Fold id="ai-looks" title="Themes and layouts" summary={`${looksDone} proposed before`} flush data={{ "data-kit-card": "looks" }}>
                  <LookSection />
                </Fold>
              )}
            </>
          )}
          <Fold
            id={DEVELOPERS_FOLD}
            title="For developers"
            summary={mcp ? `${toolsSummary(mcp.tools)}, try a call, every call in a log, HTTP address and token` : "tools, calls, HTTP address and token"}
            bodyClass="!max-h-none"
          >
            <McpPage />
          </Fold>
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <MayDo view={mcp} error={error} auto={sends} waiting={feed?.pending.length ?? 0} />
          <ProposalsSettings mcp={mcp} sandbox={sandbox} layout="card" />
          {mcp && <ConnectPanel view={mcp} another={!alone} auto={sends} />}
        </div>
      </div>
    </div>
  );
}
