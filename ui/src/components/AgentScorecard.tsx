// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The "Agents" mode of the Scorecard (v1.2.3): one row per AI agent that proposed orders, with the headline numbers, each row opening to the full
// card. PAPER and LIVE are never added together: the page shows one mode at a time (the desk's own to begin with) and can switch. The figures
// and the reasons a number is missing are src/agentScorecard.ts; this file only lays them out.

import { Fragment, useEffect, useState } from "react";
import { explainError } from "../errors";
import { cx } from "../format";
import {
  ATTRIBUTION_LINE,
  DEFAULT_SORT,
  EMPTY_HINT,
  EMPTY_TITLE,
  NEVER_TRADES_LINE,
  SC_MODES,
  SC_RANGES,
  SHADOW_LINE,
  cardSections,
  headline,
  modeLabel,
  modeLine,
  nextSort,
  parseRange,
  rangeHint,
  rangeLabel,
  readScorecard,
  rowTitle,
  scorecardUrl,
  shadowCoverage,
  sortRows,
  storeLine,
  type Cell,
  type Section,
  type Sort,
  type SortKey,
} from "../agentScorecard";
import { openSetupAt } from "../proposalsStore";
import { setIdentityTerms } from "../shareMode";
import { get, useStore } from "../store";
import type { AgentRow, AgentScorecardFeed, AgentScorecardMode, AgentScorecardRange } from "../types";
import { PagePanel, useOnPage } from "./page/parts";
import { EmptyState } from "./ui";

const RANGE_KEY = "kerf.agentsRange";
const POLL_MS = 10_000;

function readRange(): AgentScorecardRange {
  try {
    return parseRange(localStorage.getItem(RANGE_KEY));
  } catch {
    return parseRange(null);
  }
}

interface Answer {
  /** what it was asked for (a reply can land after the choice changed) */
  range: AgentScorecardRange;
  mode: AgentScorecardMode;
  feed: AgentScorecardFeed;
}

/**
 * `GET /api/proposals/scorecard` for a range and a mode: at once, again when either changes, when a proposal is decided or filled (the queue's
 * `seq`) and every 10 s while the mode is open. An error is reported and the last answer stays. A core that has no such route (1.2.2) is said so.
 */
function useAgentScorecard(range: AgentScorecardRange, mode: AgentScorecardMode): { answer: Answer | null; error: string; older: boolean } {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState("");
  const [older, setOlder] = useState(false);
  const seq = useStore((s) => s.state?.proposals?.seq ?? 0);
  useEffect(() => {
    let alive = true;
    let busy = false;
    const load = async () => {
      if (!alive || busy) return;
      busy = true;
      try {
        const feed = readScorecard(await get<unknown>(scorecardUrl(range, mode)));
        if (!alive) return;
        if (feed) {
          // the names the agents gave themselves are hidden by share mode wherever they are written
          setIdentityTerms(feed.rows.map((row) => row.label), "agents");
          setAnswer({ range, mode, feed });
          setError("");
          setOlder(false);
        } else {
          setOlder(true);
        }
      } catch (e) {
        if (!alive) return;
        // a 404 is a desk older than agent proposals: not an outage
        if ((e as { status?: number }).status === 404) setOlder(true);
        else setError(`Agent scorecard not loaded: ${explainError(e)}`);
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [range, mode, seq]);
  return { answer, error, older };
}

function Figure(props: { cell: Cell; field?: string; className?: string }) {
  const { cell } = props;
  return (
    <span className={cx("num", cell.tone, props.className)} title={cell.title} data-agent-field={props.field} data-missing={cell.missing ? "1" : undefined}>
      {cell.text}
    </span>
  );
}

function SectionBlock(props: { section: Section }) {
  return (
    <section className="min-w-0" aria-label={props.section.title}>
      <div className="label mb-0.5 px-3 pt-2">{props.section.title}</div>
      {props.section.lines.map((line) => (
        <div key={line.label} className={cx("flex items-baseline justify-between gap-2 border-b border-line/60 py-1 pr-3 text-read last:border-b-0", line.sub ? "pl-6" : "pl-3")} title={line.cell.title}>
          <span className={cx("min-w-0 truncate", line.sub ? "text-fg-faint" : "text-fg-dim")}>{line.label}</span>
          <Figure cell={line.cell} field={line.label} className="shrink-0 text-right text-read" />
        </div>
      ))}
    </section>
  );
}

function ExpandedCard(props: { row: AgentRow }) {
  const sections = cardSections(props.row);
  const [decisions, executed, shadow] = sections;
  const s = props.row.shadow;
  return (
    <div className="grid grid-cols-2 gap-x-1 bg-ink-900/60" data-agent-card={props.row.label}>
      <div className="min-w-0">
        <SectionBlock section={decisions} />
        <SectionBlock section={shadow} />
        <p className="px-3 pb-2 pt-1 text-read leading-snug text-fg-faint" data-agent-shadow-coverage>
          Rejected: 30 s {shadowCoverage(s.rejected, "h30s")}; 5 min {shadowCoverage(s.rejected, "h5m")}.
        </p>
      </div>
      <div className="min-w-0">
        <SectionBlock section={executed} />
      </div>
    </div>
  );
}

const COLUMNS: { key: SortKey | null; label: string; hint: string; align: "left" | "right"; width?: number }[] = [
  { key: "name", label: "Agent", hint: "The name the agent gave itself", align: "left" },
  { key: "proposed", label: "Proposed", hint: "Proposals that entered the queue in this range", align: "right", width: 88 },
  { key: null, label: "Confirmed", hint: "Confirmed by you, and by the PAPER auto-confirm", align: "right", width: 96 },
  { key: "pnl", label: "P&L after fees", hint: "Realized after fees. What is still open is marked to market and shown apart, labelled open.", align: "right", width: 132 },
  { key: "volume", label: "Volume", hint: "Everything the agent's confirmed orders filled", align: "right", width: 76 },
];

/** The heads on the page AI assistant: the same figures, in the words of the person who reads them. */
const PAGE_HEADS: Record<string, string> = { Agent: "Assistant", Confirmed: "You confirmed", "P&L after fees": "Result after fees" };

function Table(props: { rows: AgentRow[]; /** Auto-confirm has confirmed some of them: the head does not say that the person did */ auto?: boolean }) {
  const page = useOnPage();
  const headOf = (label: string) => (page && !(label === "Confirmed" && props.auto) ? (PAGE_HEADS[label] ?? label) : label);
  const [sort, setSort] = useState<Sort>(DEFAULT_SORT);
  const [open, setOpen] = useState<string | null>(null);
  const rows = sortRows(props.rows, sort);
  return (
    <table className="tbl-fixed" data-agents-table>
      <colgroup>
        {COLUMNS.map((column) => (
          // a column grows with the text size (its head in capitals: about 8 px a step), or "CONFIRMED" runs into the next head at text 15
          <col key={column.label} style={column.width ? { width: `calc(${column.width}px + 8 * var(--k-fs-step))` } : undefined} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {COLUMNS.map((column) => (
            <th key={column.label} className={cx("th px-1.5", column.align === "right" && "text-right")} title={column.hint} aria-sort={column.key && sort.key === column.key ? (sort.dir === 1 ? (column.key === "name" ? "ascending" : "descending") : column.key === "name" ? "descending" : "ascending") : undefined}>
              {column.key ? (
                <button type="button" className="inline-flex items-center gap-1 hover:text-fg-strong" data-agents-sort={column.key} onClick={() => setSort(nextSort(sort, column.key as SortKey))}>
                  {headOf(column.label)}
                  {sort.key === column.key && <span aria-hidden="true">{(sort.dir === 1) === (column.key !== "name") ? "↓" : "↑"}</span>}
                </button>
              ) : (
                headOf(column.label)
              )}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const h = headline(row);
          const expanded = open === row.key;
          return (
            <Fragment key={row.key}>
              <tr className={cx("cursor-pointer align-top hover:bg-ink-800/60", expanded && "bg-ink-800/60")} data-agent-row={row.label} data-expanded={expanded ? "1" : undefined} title={rowTitle(row)} onClick={() => setOpen(expanded ? null : row.key)}>
                <td className="td px-1.5 font-sans font-semibold text-fg">
                  <button type="button" className="flex w-full min-w-0 items-center gap-1 rounded-ctl text-left" aria-expanded={expanded} aria-label={`${row.label}: ${expanded ? "close" : "open"} the card`}>
                    <span aria-hidden="true" className="w-3 shrink-0 text-fg-faint">
                      {expanded ? "▾" : "▸"}
                    </span>
                    <bdi className="min-w-0 truncate">{page ? row.client || h.name : h.name}</bdi>
                  </button>
                </td>
                <td className="td num px-1.5 text-right text-fg" data-agent-field="Proposed">
                  {h.proposed}
                </td>
                <td className="td num px-1.5 text-right text-fg" title={h.decided} data-agent-field="Confirmed">
                  {h.confirmed}
                </td>
                <td className="td px-1.5 text-right">
                  <Figure cell={h.pnl} field="P&L after fees" />
                  {h.open && <Figure cell={h.open} field="Open" className="block text-read" />}
                </td>
                <td className="td px-1.5 text-right">
                  <Figure cell={h.volume} field="Volume" />
                </td>
              </tr>
              {expanded && (
                <tr>
                  <td colSpan={COLUMNS.length} className="p-0">
                    <ExpandedCard row={row} />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/** The body of the Agents mode: the controls (mode and range), the table, the empty state and the honest lines. */
export function AgentsBody() {
  const page = useOnPage();
  const deskLive = useStore((s) => s.hello?.exec_mode === "live");
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const deskMode: AgentScorecardMode = deskLive ? "live" : "paper";
  const [range, setRangeState] = useState<AgentScorecardRange>(readRange);
  // the desk's own mode first; the other one is one press away (its numbers are never added to these)
  const [mode, setMode] = useState<AgentScorecardMode>(deskMode);
  const setRange = (next: AgentScorecardRange) => {
    setRangeState(next);
    try {
      localStorage.setItem(RANGE_KEY, next);
    } catch {
      // remembered for this page only
    }
  };
  const { answer, error, older } = useAgentScorecard(range, mode);
  const feed = answer?.feed ?? null;
  // the previous choice's numbers stay, dimmed, until the new one is in
  const outdated = answer != null && (answer.range !== range || answer.mode !== mode);
  const modes = (
    <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Mode of the numbers">
      {SC_MODES.map((value) => (
        <button key={value} type="button" aria-pressed={mode === value} className={cx("seg px-1.5", mode === value && "seg-on")} data-agents-mode-button={value} onClick={() => setMode(value)} title={value === deskMode ? "The mode this desk runs in" : "The other mode: its numbers are kept apart from this desk's"}>
          {modeLabel(value)}
        </button>
      ))}
    </span>
  );
  const ranges = (
    <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Range">
      {SC_RANGES.map((value) => (
        <button key={value} type="button" aria-pressed={range === value} className={cx("seg px-1.5", range === value && "seg-on")} data-agents-range-button={value} onClick={() => setRange(value)} title={rangeHint(value)}>
          {rangeLabel(value)}
        </button>
      ))}
    </span>
  );
  const inside = (
    <>
      {feed && !(page && mode === deskMode) && (
        <div className="shrink-0 border-b border-line px-3 py-1 text-read text-fg-faint" data-agents-modeline>
          {modeLine(feed, deskMode)}
        </div>
      )}
      {error && (
        <div className="shrink-0 truncate border-b border-ask/40 bg-ask/10 px-3 py-1 text-read text-ask" title={error} data-agents-error>
          {error}
        </div>
      )}
      {/* the table scrolls inside the panel; the honest lines under it stay in view */}
      <div className={cx("min-h-0 flex-1 overflow-y-auto", outdated && "opacity-50")}>
        {older ? (
          <EmptyState name="agents-unavailable" title="This desk has no agent scorecard" hint="It is older than agent proposals. Update KERF to let an agent propose orders." />
        ) : feed == null ? (
          <div className="px-3 py-6 text-center text-read text-fg-faint">{error ? "No answer yet" : "Loading the agents…"}</div>
        ) : feed.rows.length === 0 ? (
          <EmptyState
            name="agents-empty"
            title={EMPTY_TITLE}
            hint={EMPTY_HINT}
            action={
              <button type="button" className="btn" data-agents-setup onClick={() => openSetupAt("feeds", "mcp")}>
                Open Setup, MCP
              </button>
            }
          />
        ) : (
          <Table rows={feed.rows} auto={feed.rows.some((row) => row.counts.confirmed_auto > 0)} />
        )}
      </div>
      <div className="shrink-0 space-y-0.5 border-t border-line px-3 py-1.5 text-read leading-snug text-fg-faint">
        {feed && (
          <p data-agents-store className={cx(feed.truncated && "text-amber")}>
            {storeLine(feed)}
          </p>
        )}
        {/* the three paragraphs of how the figures are counted stand behind one line */}
        <details data-agents-notes>
          <summary className="btn btn-sm w-fit cursor-pointer list-none">How this is counted</summary>
          <div className="mt-0.5 space-y-0.5">
            <p data-agents-honesty className="text-fg-dim">
              {SHADOW_LINE}
            </p>
            <p>{ATTRIBUTION_LINE}</p>
            <p>{NEVER_TRADES_LINE}</p>
          </div>
        </details>
      </div>
    </>
  );
  const attrs = { "data-agents-tab": "", "data-agents-mode": mode, "data-agents-range": range };
  // on the page AI assistant the choices stand in the panel's own head
  if (page)
    return (
      <PagePanel title="How its ideas did" sub={sandbox ? "example: made-up assistants" : mode === "paper" ? "simulated money" : feed?.network === "testnet" ? "test money" : "real money"} flush right={<>{modes}{ranges}</>} data={{ "data-kit-card": "agent-scorecard", "data-agent-scorecard-page": "" }}>
        <div className="flex min-h-0 flex-1 flex-col" {...attrs}>
          {inside}
        </div>
      </PagePanel>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col" {...attrs}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-3 py-1.5">
        {modes}
        {ranges}
      </div>
      {inside}
    </div>
  );
}
