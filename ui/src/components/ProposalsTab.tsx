// The PROPOSALS tab of the bottom panel (v1.2.3): what AI agents proposed. The ones that wait are on top with the same Confirm and Reject as the
// notice; below them what became of the ones that were decided (time, agent, market, side, size, method, outcome, how long it took, what it
// became or why it was refused), with a filter by agent and by outcome. The words and the rules are src/proposals.ts.

import { useState } from "react";
import { cx, fmtClock, fmtSizeUsd } from "../format";
import { useRoomLevels } from "../fitRoom";
import { readLooks } from "../lookProposals";
import { STATUS_CHOICES, STATUS_WORD, NO_FILTER, becameOf, confirmBlock, countdownOf, decisionTime, filterHistory, methodWords, sourceChoices, sourceName, stopWords, type HistoryFilter } from "../proposals";
import { contextFor, openSetupAt, showWhatItBecame, useHistory, useProposals } from "../proposalsStore";
import type { Proposal, ProposalStatus } from "../types";
import { LookSection } from "./LookProposals";
import { ModeChip, ProposalActions, Reason, SideWord } from "./ProposalsParts";
import { openAgentScorecard } from "./Scorecard";
import { EmptyState } from "./ui";
import { Select } from "./Select";

const STATUS_TONE: Record<ProposalStatus, string> = {
  pending: "border-accent/50 text-accent",
  executed: "border-ink-600 bg-ink-700 text-fg-strong",
  failed: "border-ask/50 text-ask-soft",
  rejected: "border-line-strong text-fg-dim",
  expired: "border-amber/40 text-amber",
  cancelled: "border-amber/40 text-amber",
};

function Empty() {
  return (
    <EmptyState
      name="proposals-empty"
      title="No agent or strategy has proposed an order yet"
      hint={
        <>
          A proposal is an order an AI agent or a strategy asks for. Nothing is sent until you confirm it here or in the notice.
          <br />
          Connect an agent over MCP in Setup, Feeds &amp; MCP: switch MCP on and Read-only off. Or run a strategy in Propose mode: Scripts, Run as strategy.
        </>
      }
      action={
        <button type="button" className="btn" data-proposals-setup onClick={() => openSetupAt("feeds", "mcp")}>
          Open Setup, MCP
        </button>
      }
    />
  );
}

function PendingRow(props: { p: Proposal; view: ReturnType<typeof useProposals>; first: boolean; block: string | null }) {
  const { p, view } = props;
  const left = countdownOf(p, view.now);
  const stop = stopWords(p);
  return (
    <tr className={cx("align-top", props.first && "bg-accent/[0.05]")} data-proposal-row={p.id} data-proposal-next={props.first ? "1" : undefined} data-side={p.side}>
      <td className="td num text-fg-dim">{fmtClock(p.created_ms)}</td>
      <td className="td proposal-agent-cell max-w-[150px] truncate font-sans text-fg" title={sourceName(p)}>
        <bdi>{sourceName(p)}</bdi>
      </td>
      <td className="td font-sans font-semibold text-fg">{p.name || p.coin}</td>
      <td className="td">
        <SideWord p={p} />
      </td>
      <td className="td num font-semibold text-fg-strong">{fmtSizeUsd(p.size_usd)}</td>
      <td className="td font-sans text-fg">
        {methodWords(p)}
        {stop && <span className="block text-read text-fg-dim">{stop}</span>}
      </td>
      <td className="td proposal-reason-cell !whitespace-normal font-sans">
        <Reason id={p.id} text={p.reason} open={view.open.includes(p.id)} />
      </td>
      <td className={cx("td num", left.left_ms < 10_000 ? "text-amber" : "text-fg-dim")} data-proposal-left>
        {left.text}
      </td>
      <td className="td proposal-actions-cell !whitespace-normal">
        <ProposalActions p={p} view={view} block={props.block} wide />
      </td>
    </tr>
  );
}

/**
 * The waiting proposal as a card, for a panel too narrow for the table: what the row says, wrapped to the room; the reason and the two buttons under it,
 * side by side while the card is wide enough for both, else the buttons on a line of their own.
 */
function PendingCard(props: { p: Proposal; view: ReturnType<typeof useProposals>; first: boolean; block: string | null }) {
  const { p, view } = props;
  const left = countdownOf(p, view.now);
  const stop = stopWords(p);
  return (
    <div className={cx("border-t border-line/60 px-2 py-1.5", props.first && "bg-accent/[0.05]")} data-proposal-row={p.id} data-proposal-next={props.first ? "1" : undefined} data-side={p.side}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="num text-fg-dim">{fmtClock(p.created_ms)}</span>
        <span className="min-w-0 max-w-full truncate font-sans text-fg" title={sourceName(p)}>
          <bdi>{sourceName(p)}</bdi>
        </span>
        <span className="font-sans font-semibold text-fg">{p.name || p.coin}</span>
        <SideWord p={p} />
        <span className="num font-semibold text-fg-strong">{fmtSizeUsd(p.size_usd)}</span>
        <span className="font-sans text-fg">{methodWords(p)}</span>
        {stop && <span className="font-sans text-read text-fg-dim">{stop}</span>}
        <span className={cx("num ml-auto", left.left_ms < 10_000 ? "text-amber" : "text-fg-dim")} data-proposal-left>
          {left.text}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-end gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-[1_1_180px] self-start font-sans">
          <Reason id={p.id} text={p.reason} open={view.open.includes(p.id)} />
        </div>
        <div className="proposal-card-actions min-w-0 flex-[1_1_320px]">
          <ProposalActions p={p} view={view} block={props.block} wide />
        </div>
      </div>
    </div>
  );
}

/** What a decided proposal became: the button that shows it where it has a target, else the words. */
function Became(props: { p: Proposal; became: string }) {
  const { p, became } = props;
  const target = p.status === "executed" && (p.execution?.task_id != null || p.execution?.cloid);
  return target ? (
    <button type="button" className="rounded-ctl text-left text-fg underline decoration-line-strong underline-offset-2 hover:text-fg-strong" data-proposal-show title="Show it" onClick={() => showWhatItBecame(p)}>
      {became}
    </button>
  ) : (
    <>{became}</>
  );
}

/** A decided proposal as a card, for a panel too narrow for the table. */
function HistoryCard(props: { p: Proposal }) {
  const { p } = props;
  const became = becameOf(p);
  return (
    <div className="border-t border-line/60 px-2 py-1.5" data-proposal-history={p.id} data-status={p.status} data-side={p.side}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="num text-fg-dim">{fmtClock(p.created_ms)}</span>
        <span className="min-w-0 max-w-full truncate font-sans text-fg" title={sourceName(p)}>
          <bdi>{sourceName(p)}</bdi>
        </span>
        <span className="font-sans font-semibold text-fg">{p.name || p.coin}</span>
        <SideWord p={p} />
        <span className="num font-semibold text-fg-strong">{fmtSizeUsd(p.size_usd)}</span>
        <span className="font-sans text-fg">{methodWords(p)}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className={cx("chip whitespace-nowrap", STATUS_TONE[p.status])} data-proposal-status={p.status}>
          {STATUS_WORD[p.status]}
        </span>
        {p.decided_by === "auto_paper" && <span className="text-read text-fg-faint">auto</span>}
        <span className="num text-fg-dim">{decisionTime(p)}</span>
        <span className="min-w-0 break-words font-sans text-fg-dim" title={became}>
          <Became p={p} became={became} />
        </span>
      </div>
    </div>
  );
}

function HistoryRow(props: { p: Proposal }) {
  const { p } = props;
  const became = becameOf(p);
  const target = p.status === "executed" && (p.execution?.task_id != null || p.execution?.cloid);
  return (
    <tr data-proposal-history={p.id} data-status={p.status} data-side={p.side}>
      <td className="td num text-fg-dim">{fmtClock(p.created_ms)}</td>
      <td className="td proposal-agent-cell max-w-[150px] truncate font-sans text-fg" title={sourceName(p)}>
        <bdi>{sourceName(p)}</bdi>
      </td>
      <td className="td font-sans font-semibold text-fg">{p.name || p.coin}</td>
      <td className="td">
        <SideWord p={p} />
      </td>
      <td className="td num font-semibold text-fg-strong">{fmtSizeUsd(p.size_usd)}</td>
      <td className="td font-sans text-fg">{methodWords(p)}</td>
      <td className="td">
        <span className={cx("chip whitespace-nowrap", STATUS_TONE[p.status])} data-proposal-status={p.status}>
          {STATUS_WORD[p.status]}
        </span>
        {p.decided_by === "auto_paper" && <span className="ml-1 text-read text-fg-faint">auto</span>}
      </td>
      <td className="td num text-fg-dim">{decisionTime(p)}</td>
      <td className="td proposal-became-cell max-w-[280px] truncate font-sans text-fg-dim" title={became}>
        {target ? (
          <button type="button" className="rounded-ctl text-fg underline decoration-line-strong underline-offset-2 hover:text-fg-strong" data-proposal-show title="Show it" onClick={() => showWhatItBecame(p)}>
            {became}
          </button>
        ) : (
          became
        )}
      </td>
    </tr>
  );
}

/** Where the waiting table gives way as its room narrows (src/fitRoom.ts, index.css `[data-fit]`): 1 the reason and the cells' padding, 2 the key chips (the keys stay in the tooltips), 3 a card each. */
const PENDING_CARDS = 3;
/** The decided table: 1 the cells' padding and the long cells, 2 a card each. */
const HISTORY_CARDS = 2;

function PendingSection(props: { feed: NonNullable<ReturnType<typeof useProposals>["feed"]>; view: ReturnType<typeof useProposals> }) {
  const { feed, view } = props;
  const [roomRef, level] = useRoomLevels(PENDING_CARDS);
  return (
    <section ref={roomRef} aria-label="Waiting for you" data-proposals-pending data-fit={level > 0 ? level : undefined}>
      <div className="flex items-center gap-2 px-3 pb-0.5 pt-2">
        <span className="label">Waiting for you</span>
        <ModeChip mode={feed.mode} />
      </div>
      {feed.pending.length === 0 ? (
        <p className="px-3 pb-2 text-fg-faint" data-proposals-none>
          Nothing is waiting for you.
        </p>
      ) : level === PENDING_CARDS ? (
        <div data-proposals-cards>
          {feed.pending.map((p, index) => (
            <PendingCard key={p.id} p={p} view={view} first={index === 0} block={blockOf(p, view)} />
          ))}
        </div>
      ) : (
        <table className="w-full" data-proposals-pending-table data-fit-table>
          <thead>
            <tr>
              {["Time", "Agent", "Market", "Side", "Size", "Method", "Reason", "Left", ""].map((name) => (
                <th key={name || "actions"} className="th">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {feed.pending.map((p, index) => (
              <PendingRow key={p.id} p={p} view={view} first={index === 0} block={blockOf(p, view)} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function HistorySection(props: { history: ReturnType<typeof useHistory>; rows: Proposal[] }) {
  const { history, rows } = props;
  const [roomRef, level] = useRoomLevels(HISTORY_CARDS);
  return (
    <section ref={roomRef} aria-label="Decided" data-proposals-history data-fit={level > 0 ? level : undefined}>
      <div className="flex items-center gap-2 px-3 pb-0.5 pt-2">
        <span className="label">Decided</span>
        <span className="num text-read text-fg-faint" data-proposals-history-count>
          {rows.length === history.rows.length ? `${history.rows.length}${history.total > history.rows.length ? ` of ${history.total}` : ""}` : `${rows.length} of ${history.rows.length}`}
        </span>
      </div>
      {history.rows.length === 0 ? (
        <p className="px-3 pb-2 text-fg-faint">Nothing has been decided yet.</p>
      ) : rows.length === 0 ? (
        <EmptyState name="proposals-no-match" title="No proposal matches this filter" hint="Choose another agent or outcome." />
      ) : level === HISTORY_CARDS ? (
        <div data-proposals-cards>
          {rows.map((p) => (
            <HistoryCard key={p.id} p={p} />
          ))}
        </div>
      ) : (
        <table className="w-full" data-proposals-history-table data-fit-table>
          <thead>
            <tr>
              {["Time", "Agent", "Market", "Side", "Size", "Method", "Outcome", "Took", "Became"].map((name) => (
                <th key={name} className="th">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <HistoryRow key={p.id} p={p} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function ProposalsTab() {
  const view = useProposals();
  const history = useHistory();
  const [filter, setFilter] = useState<HistoryFilter>(NO_FILTER);
  const feed = view.feed;
  if (!feed) {
    return (
      <div data-proposals-tab>
        <EmptyState name="proposals-unavailable" title="This desk has no proposal queue" hint="It is older than agent proposals. Update KERF to let an agent propose orders." />
      </div>
    );
  }
  const rows = filterHistory(history.rows, filter);
  const choices = sourceChoices(history.rows);
  // the themes and layouts agents proposed are listed after the orders (components/LookProposals.tsx); the tab is empty only when there are none of either
  const looks = readLooks(feed.looks);
  const empty = feed.pending.length === 0 && history.rows.length === 0 && (looks?.pending.length ?? 0) === 0 && (looks?.finished.length ?? 0) === 0;
  const used = feed.used;
  const settings = feed.settings;
  return (
    <div className="min-h-full text-read" data-proposals-tab data-pending={feed.pending.length}>
      {empty ? (
        <Empty />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-3 py-1.5" data-proposals-summary>
            <span className="label">Waiting</span>
            <span className="num text-fg" data-proposals-waiting>
              {feed.pending.length}
              {settings ? ` of ${settings.max_pending}` : ""}
            </span>
            {used && settings && (
              <span className="num text-fg-dim" title="The size of everything proposed in the last hour that was not rejected and was not a close of a position, against the limit per hour">
                Last hour {fmtSizeUsd(used.hour_usd)} of {fmtSizeUsd(settings.max_usd_per_hour)}
              </span>
            )}
            {feed.note && <span className="text-amber">{feed.note}</span>}
            <span className="ml-auto flex max-w-full flex-wrap items-center gap-2">
              <button type="button" className="btn btn-sm shrink-0 whitespace-nowrap px-2 text-read" data-proposals-scorecard title="How each agent's proposals did: counts, time to decide, P&L after fees, and what the rejected ones would have made" onClick={openAgentScorecard}>
                Agent scorecard
              </button>
              <Select size="sm" className="!w-[170px] !max-w-full" label="Show the proposals of one agent or strategy" title="Filter the decided proposals by agent or strategy" value={filter.source} data={{ "proposals-filter": "source" }} options={choices} onChange={(source) => setFilter({ ...filter, source })} />
              <Select size="sm" className="!w-[140px] !max-w-full" label="Show the proposals with one outcome" title="Filter the decided proposals by outcome" value={filter.status} data={{ "proposals-filter": "status" }} options={STATUS_CHOICES} onChange={(status) => setFilter({ ...filter, status })} />
            </span>
          </div>

          <PendingSection feed={feed} view={view} />
          <HistorySection history={history} rows={rows} />
          <LookSection />
        </>
      )}
    </div>
  );
}


function blockOf(p: Proposal, view: ReturnType<typeof useProposals>): string | null {
  // the context is read now, the clock is the view's: the countdown and the reason agree
  return confirmBlock(p, { ...contextFor(p), now: view.now });
}
