// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useRef, useState, type ReactNode } from "react";
import { explainError } from "../errors";
import { cx, fmtCompact, fmtSignedBps, fmtSignedUsd, fmtUsd, shortAddr } from "../format";
import { useInsideWindow } from "../placeMenu";
import { createCell } from "../prefs";
import { currentDesk } from "../deskShell";
import { JOURNAL_RANGES, fileLine, journalCells, journalCsvUrl, journalSlip, journalUrl, nextJournalSort, parseRange, rangeHint, rangeLabel, sortJournalRows, type JournalSort, type JournalSortKey } from "../journal";
import { get, useStore } from "../store";
import { feeSavingsText } from "../tca";
import type { Journal, JournalRange, JournalRow } from "../types";
import { AgentsBody } from "./AgentScorecard";
import { CloseIcon } from "./header/icons";
import { useOpenFocus } from "./popFocus";

/** Dollars with 4 decimals below $1 (a session's first fills are worth cents: -$0.0024, not +$0.00). */
function money(value: number): string {
  const abs = Math.abs(value);
  return fmtSignedUsd(value, abs > 0 && abs < 1 ? 4 : 2);
}

export function tone(value: number | null | undefined, epsilon = 0.004): string {
  if (value == null || !isFinite(value)) return "text-fg-faint";
  return value > epsilon ? "text-bid" : value < -epsilon ? "text-ask" : "text-fg-dim";
}

function Row(props: { label: string; hint: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line/60 px-3 py-1.5 last:border-b-0" title={props.hint}>
      <span className="text-caption uppercase tracking-wider text-fg-dim">{props.label}</span>
      <span className="num text-right text-read">{props.children}</span>
    </div>
  );
}

// what execution did for this session, against what KERF charged
export function ScorecardBody() {
  const card = useStore((s) => s.state?.session.scorecard);
  const feeSavings = useStore((s) => s.state?.session.fee_savings_usd ?? null);
  const taskSavings = useStore((s) => s.state?.session.savings_usd ?? 0);
  const journal = useStore((s) => s.state?.session.fills_journal ?? 0);
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  if (!card) return <div className="px-3 py-6 text-center text-read text-fg-faint">Waiting for the engine…</div>;
  const markout = (bps: number | null, usd: number, n: number) =>
    n === 0 ? (
      <span className="text-fg-faint">n/a</span>
    ) : (
      <span className={tone(bps, 0.05)}>
        {fmtSignedBps(bps, 1)} <span className="text-fg-faint">({money(usd)})</span>
      </span>
    );
  return (
    <>
      <Row label="Fee savings" hint="What every maker fill of this session saved against the taker rate, whatever order made it (Smart Maker, 1-click limit, Ladder, Iceberg, a resting limit…): all fees it paid are counted, KERF's included. The same number as Fee savings in Desk Health and SAVED BY MAKER FILLS in the audit.">
        <span className={tone(feeSavings)} data-scorecard-fee-savings>
          {feeSavingsText(feeSavings)}
        </span>
      </Row>
      <Row label="Tasks vs taker (price + fee)" hint="What Smart Maker, pairs, router and TWAP saved against a market order at their start: a better price plus the fee edge, net of KERF's builder fee. A different measure from the fee savings above: it counts those tasks only, and the price they got.">
        <span className={tone(taskSavings, 0)}>{money(taskSavings)}</span>
      </Row>
      <Row label="Task fee edge" hint="The fee part of the line above: maker instead of taker fees on the passive (Smart Maker / pair) fills, already net of KERF's builder fee at your VIP tier (0.0 to 0.5 bps)">
        <span className={tone(card.fee_saved_usd, 0)}>{money(card.fee_saved_usd)}</span>{" "}
        <span className="text-fg-faint">{card.fee_saved_bps != null ? `(${fmtSignedBps(card.fee_saved_bps, 2)})` : ""}</span>
      </Row>
      <Row label="Book impact saved" hint="A better average price than sweeping the visible book with a market order when each task started (spread + impact avoided)">
        <span className={tone(card.impact_saved_usd, 0)}>{money(card.impact_saved_usd)}</span>
      </Row>
      {card.twap_usd > 0 && (
        <Row label="Saved vs Native HL TWAP" hint="Passive TWAP fills against taking each slice at its start (sweep price + taker fee), net of maker and builder fees. Included in the totals above.">
          <span className={tone(card.twap_saved_usd, 0)}>{money(card.twap_saved_usd)}</span>{" "}
          <span className="text-fg-faint">{card.twap_saved_bps != null ? `(${fmtSignedBps(card.twap_saved_bps, 1)})` : ""}</span>
        </Row>
      )}
      <Row label="Anti-Snipe Shield" hint="Retreats ahead of a move; a retreat is confirmed when the price then moved through the old level within 3 s. The dollar figure estimates the adverse selection avoided (the move × the size that was resting).">
        <span className="text-fg">{card.retreats} retreats</span>
        <span className="text-fg-faint"> · {card.confirmed_pct != null && isFinite(card.confirmed_pct) ? `${card.confirmed_pct.toFixed(0)}% confirmed` : "n/a"} · </span>
        <span className={tone(card.shield_saved_usd, 0)}>est. {money(card.shield_saved_usd)}</span>
      </Row>
      <Row label="Avg markout +5s" hint="Notional-weighted average move of the mid 5 s after each fill, in your favor (+) or against you (-)">
        {markout(card.markout_5s_bps, card.markout_5s_usd, card.markouts_5s)}
      </Row>
      <Row label="Avg markout +30s" hint="The same 30 s after each fill">
        {markout(card.markout_30s_bps, card.markout_30s_usd, card.markouts_30s)}
      </Row>
      <div className="border-t border-line bg-ink-900/60 px-3 py-2" title="Execution value: the fee saving before KERF's fee + book impact saved + the shield estimate. KERF fee: the builder fee paid on the fills of KERF's post-only algorithm orders (a manual or a taker order carries none).">
        <div className="label mb-1">Net value vs KERF fee</div>
        <div className="num flex items-baseline justify-between text-read">
          <span className="text-fg-dim">
            KERF fee paid <span className="text-fg">{fmtUsd(card.kerf_fee_usd, 4)}</span>
          </span>
          <span className="text-fg-dim">
            execution value <span className={tone(card.value_usd, 0)}>{money(card.value_usd)}</span>
          </span>
        </div>
        {/* the empty state is a quiet line, not the biggest text of the card; the row keeps the height of the figure, so the first fill moves nothing */}
        <div className={cx("num mt-1 min-h-[22px] text-right text-hero-sm font-bold", tone(card.net_usd, 0))}>
          {card.fills === 0 ? <span className="font-sans text-read font-normal text-fg-faint" data-scorecard-empty>No fills yet</span> : <>net {money(card.net_usd)}</>}
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-1.5">
        <span className="text-read leading-snug text-fg-faint">
          {card.fills} fills · ${fmtCompact(card.volume_usd)}
          {paper ? " · paper: simulated fills, no latency or impact" : ""}
        </span>
        <a
          className={cx("btn btn-sm shrink-0 px-2 text-read", journal === 0 && "pointer-events-none opacity-40")}
          href="/api/session.csv"
          download
          title="Save the session's fills with their +5 s / +30 s markouts as a .csv file on this computer"
          aria-disabled={journal === 0}
        >
          Export session CSV
        </a>
      </div>
    </>
  );
}

const JOURNAL_RANGE_KEY = "kerf.journalRange";
const JOURNAL_POLL_MS = 10_000;

function readRange(): JournalRange {
  try {
    return parseRange(localStorage.getItem(JOURNAL_RANGE_KEY));
  } catch {
    return "session";
  }
}

interface JournalAnswer {
  /** the range it was asked for (a reply can land after the range changed) */
  range: JournalRange;
  journal: Journal;
}

// One journal request at a time on this page, even across a closed and reopened panel: a request
// asked while one is out waits for it, and only the newest one waits.
let journalBusy = false;
let journalNext: (() => Promise<void>) | null = null;

function oneJournalRequest(request: () => Promise<void>) {
  if (journalBusy) {
    journalNext = request;
    return;
  }
  journalBusy = true;
  request().finally(() => {
    journalBusy = false;
    const next = journalNext;
    journalNext = null;
    if (next) oneJournalRequest(next);
  });
}

/**
 * `GET /api/journal` for a range: at once, again when the range changes and every 10 s while the
 * mode is open. An error is reported and the last answer stays.
 */
export function useJournal(range: JournalRange): { answer: JournalAnswer | null; error: string } {
  const [answer, setAnswer] = useState<JournalAnswer | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    // a request that waited past a range change or a close is dropped, not sent
    const request = async () => {
      if (!alive) return;
      try {
        const journal = await get<Journal>(journalUrl(range, currentDesk().dayStartH));
        if (!alive) return;
        setAnswer({ range, journal });
        setError("");
      } catch (e) {
        if (alive) setError(`Journal not loaded: ${explainError(e)}`);
      }
    };
    oneJournalRequest(request);
    const timer = setInterval(() => {
      if (!document.hidden) oneJournalRequest(request);
    }, JOURNAL_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [range]);
  return { answer, error };
}

function JournalLine(props: { row: JournalRow; total?: boolean }) {
  // the name the market list has now, for a record written while the market was unknown (@107)
  const known = useStore((s) => s.marketByCoin.get(props.row.coin)?.name);
  const cells = journalCells(props.row, known);
  // the total stays in view under the scrolling rows
  const foot = props.total && "sticky bottom-0 z-10 border-line bg-ink-800 font-semibold";
  const num = cx("td px-1.5 text-right", foot);
  return (
    <tr title={cells.title}>
      <td className={cx("td px-1.5", foot, props.total ? "text-fg-strong" : "text-fg")}>{cells.name}</td>
      <td className={cx(num, "text-fg")}>{cells.trades}</td>
      <td className={cx(num, "text-fg")}>{cells.volume}</td>
      <td className={cx(num, "text-fg-dim")}>{cells.maker}</td>
      <td className={cx(num, tone(props.row.saved_vs_taker_usd))}>{cells.saved}</td>
      {/* slippage is a cost: a plus is red */}
      <td className={cx(num, tone(-(journalSlip(props.row).bps ?? 0)))} data-journal-slip>
        {cells.slip}
      </td>
      <td className={cx(num, tone(props.row.funding_usd ?? 0))}>{cells.funding}</td>
      <td className={cx(num, tone(props.row.net_pnl_usd))}>{cells.net}</td>
    </tr>
  );
}

// fills by market from the journal file (it outlives the session), with its own CSV export
export function JournalBody() {
  const [range, setRangeState] = useState<JournalRange>(readRange);
  const setRange = (next: JournalRange) => {
    setRangeState(next);
    try {
      localStorage.setItem(JOURNAL_RANGE_KEY, next);
    } catch {
      // remembered for this page only
    }
  };
  const { answer, error } = useJournal(range);
  const journal = answer?.journal ?? null;
  // a click on a header puts the markets in order of that column
  const [sort, setSort] = useState<JournalSort | null>(null);
  const head = (key: JournalSortKey, label: string, title?: string) => (
    <th className={cx("th px-1.5", key !== "name" && "text-right")} title={title} aria-sort={sort?.key === key ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button type="button" className={cx("uppercase hover:text-fg-strong", sort?.key === key && "text-fg-strong")} data-journal-sort={key} onClick={() => setSort(nextJournalSort(sort, key))}>
        {label}
        {sort?.key === key ? (sort.desc ? " ↓" : " ↑") : ""}
      </button>
    </th>
  );
  // the previous range's numbers stay, dimmed, until the new range is in
  const outdated = answer != null && answer.range !== range;
  // a range with funding payments and no fill still has rows to export
  const empty = !outdated && journal != null && journal.total.trades === 0 && !journal.total.funding_usd;
  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-1.5">
        <span className="seg-group seg-group-sm grid-flow-col">
          {JOURNAL_RANGES.map((value) => (
            <button key={value} type="button" aria-pressed={range === value} className={cx("seg px-1.5", range === value && "seg-on")} onClick={() => setRange(value)} title={rangeHint(value)}>
              {rangeLabel(value)}
            </button>
          ))}
        </span>
        {journal && (
          <span className="num min-w-0 truncate text-read text-fg-faint" title="the journal of this network, mode and account">
            {journal.network} · {journal.mode}
            {journal.account ? ` · ${shortAddr(journal.account)}` : ""}
          </span>
        )}
      </div>
      {error && (
        <div className="shrink-0 truncate border-b border-ask/40 bg-ask/10 px-3 py-1 text-read text-ask" title={error}>
          {error}
        </div>
      )}
      <div className={cx("min-h-0 overflow-y-auto", outdated && "opacity-50")}>
        {journal == null ? (
          <div className="px-3 py-6 text-center text-read text-fg-faint">{error ? "No journal answer yet" : "Loading the journal…"}</div>
        ) : journal.rows.length === 0 ? (
          <div className="px-3 py-6 text-center text-read text-fg-faint">No fills in this range</div>
        ) : (
          <table className="tbl-fixed">
            {/* TRADES and MAKER fit their headers (a word does not break) */}
            <colgroup>
              <col />
              <col style={{ width: 56 }} />
              <col style={{ width: 58 }} />
              <col style={{ width: 52 }} />
              <col style={{ width: 78 }} />
              <col style={{ width: 58 }} />
              <col style={{ width: 70 }} />
              <col style={{ width: 78 }} />
            </colgroup>
            <thead>
              <tr>
                {head("name", "Market")}
                {head("trades", "Trades")}
                {head("volume", "Volume")}
                {head("maker", "Maker", "share of the volume filled as a maker")}
                {head("saved", "Saved vs taker", "what the fills saved against taking the same size as a taker")}
                {head("slip", "Slip", "slippage of a trade, on average: the fill price against the mid when its order was sent, in bps of the volume (a plus is worse than the mid); in dollars a trade in the row's tooltip")}
                {head("funding", "Funding", "funding payments on the market's positions: positive received, negative paid")}
                {head("net", "Net PnL", "realized PnL minus fees (the builder fee is part of the fees) plus funding")}
              </tr>
            </thead>
            <tbody>
              {sortJournalRows(journal.rows, sort).map((row) => (
                <JournalLine key={row.coin} row={row} />
              ))}
            </tbody>
            <tfoot>
              <JournalLine row={journal.total} total />
            </tfoot>
          </table>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-3 py-1.5">
        <span className="num min-w-0 truncate text-read text-fg-faint" title={journal ? `${journal.file.records.toLocaleString("en-US")} records · one rotated file is kept next to it` : undefined}>
          {journal ? fileLine(journal.file) : "n/a"}
        </span>
        <a
          className={cx("btn btn-sm shrink-0 px-2 text-read", empty && "pointer-events-none opacity-40")}
          href={journalCsvUrl(range, currentDesk().dayStartH)}
          download
          title={`Save the fills of this range (${rangeHint(range)}) as a .csv file on this computer`}
          aria-disabled={empty}
        >
          Export CSV
        </a>
      </div>
    </>
  );
}

type PanelMode = "scorecard" | "journal" | "agents";

/** Whether the Execution Scorecard is open: the Fee savings row of Desk Health opens it, and it stands under the Desk Health button. */
export const scorecardOpen = createCell(false);

/** The mode the next opening of the panel starts in (taken by the panel and put back to the Scorecard, so Desk Health still opens that one). */
const askedMode = createCell<PanelMode>("scorecard");

/** Opens the panel on its Agents mode (the PROPOSALS tab links to it). */
export function openAgentScorecard() {
  askedMode.set("agents");
  scorecardOpen.set(true);
}

export function ScorecardPanel(props: { onClose: () => void }) {
  const asked = askedMode.use();
  const [mode, setMode] = useState<PanelMode>(asked);
  useEffect(() => {
    if (asked === "scorecard") return;
    setMode(asked);
    askedMode.set("scorecard");
  }, [asked]);
  const card = useRef<HTMLDivElement>(null);
  useInsideWindow(true, card);
  return (
    <div
      ref={card}
      data-overlay
      // never taller than the window (1080p at 150 %): the journal's and the agents' rows scroll inside
      className={cx("absolute right-0 top-full z-50 mt-2 flex max-h-[calc(100vh-72px)] max-w-[calc(100vw-24px)] flex-col rounded-card border border-line-strong bg-elevated text-left shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]", mode === "agents" ? "w-[640px]" : mode === "journal" ? "w-[560px]" : "w-[400px]")}
      role="dialog"
      aria-label="Execution scorecard"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5">
        <span className="seg-group seg-group-sm grid-flow-col">
          <button type="button" aria-pressed={mode === "scorecard"} className={cx("seg px-1.5", mode === "scorecard" && "seg-on")} onClick={() => setMode("scorecard")} title="What execution did for this session, against what KERF charged">
            Scorecard
          </button>
          <button type="button" aria-pressed={mode === "journal"} className={cx("seg px-1.5", mode === "journal" && "seg-on")} onClick={() => setMode("journal")} title="Fills by market from the execution journal, kept across sessions">
            Journal
          </button>
          <button type="button" aria-pressed={mode === "agents"} className={cx("seg px-1.5", mode === "agents" && "seg-on")} onClick={() => setMode("agents")} title="What each AI agent that proposes orders did: counts, time to decide, P&L after fees, markouts, and what the rejected ones would have made" data-scorecard-agents-tab>
            Agents
          </button>
        </span>
        <span className="label min-w-0 flex-1 truncate">{mode === "scorecard" ? "this session" : mode === "journal" ? "by market" : "by agent"}</span>
        <button type="button" className="btn btn-sm btn-icon btn-ghost -mr-1 shrink-0" onClick={props.onClose} aria-label="Close" title="Close (Esc)">
          <CloseIcon size={12} />
        </button>
      </div>
      {mode === "scorecard" ? <ScorecardBody /> : mode === "journal" ? <JournalBody /> : <div className="flex min-h-0 flex-1 flex-col"><AgentsBody /></div>}
    </div>
  );
}

/**
 * The Execution Scorecard as a popover under the Desk Health button (its Fee savings row opens it, the same panel as when it was the
 * fee savings readout of the bar). A press outside it and Esc close it. It is drawn inside the Desk Health wrapper, which is
 * the box it hangs from.
 */
export function ScorecardPopover() {
  const open = scorecardOpen.use();
  const ref = useRef<HTMLDivElement>(null);
  // its keyboard: in when it opens, back on the Desk Health button (the row that opened it is gone) when it closes
  useOpenFocus(open, () => ref.current?.querySelector<HTMLElement>('[role="dialog"]') ?? null, () => document.querySelector<HTMLElement>("[data-desk-health]"));
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      // a press on the Desk Health button belongs to the button (it closes this one itself)
      const target = event.target as Node;
      if (ref.current?.contains(target) || (target as HTMLElement).closest?.("[data-health-root]")) return;
      scorecardOpen.set(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") scorecardOpen.set(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  if (!open) return null;
  return (
    <div ref={ref}>
      <ScorecardPanel onClose={() => scorecardOpen.set(false)} />
    </div>
  );
}
