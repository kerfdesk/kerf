// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Agent Scorecard, the page's side (v1.2.3): what each AI agent that proposes orders did for the desk, per mode and range. The core adds
// it up (crates/kerf/src/agent_scorecard.rs); this file reads its answer, orders the rows and writes every figure as text with its tone and
// the reason a number is missing, as plain code so it is tested on its own (tests/v123-agent-scorecard.test.mjs). No DOM, no React.
//
// Signs follow the Execution Scorecard and the audit: a P&L is positive when it made money; fees and slippage are COSTS (positive: paid or
// lost); a markout is positive when the price moved the fill's way. A number that cannot be known is null and is written as a dash with
// the reason in its tooltip, never as a zero. The agent's name is the agent's own text: cleaned and drawn as text, never as markup.

// with its extension, so node --test loads these modules as they are
import { fmtBps, fmtPnlUsd, fmtSignedBps, fmtSpan, fmtUsd, pnlTone } from "./format.ts";
import { CLIENT_MAX, cleanText } from "./proposals.ts";
import type { AgentCounts, AgentExecuted, AgentHorizon, AgentMeasure, AgentRow, AgentScorecardFeed, AgentScorecardMode, AgentScorecardRange, AgentShadowSum, AgentSpread } from "./types";

// ---- ranges and modes

export const SC_RANGES: readonly AgentScorecardRange[] = ["session", "24h", "7d", "all"];
export const SC_MODES: readonly AgentScorecardMode[] = ["paper", "live"];
export const DEFAULT_RANGE: AgentScorecardRange = "7d";

export function parseRange(value: unknown): AgentScorecardRange {
  return SC_RANGES.includes(value as AgentScorecardRange) ? (value as AgentScorecardRange) : DEFAULT_RANGE;
}

export function parseMode(value: unknown, fallback: AgentScorecardMode = "paper"): AgentScorecardMode {
  return value === "live" ? "live" : value === "paper" ? "paper" : fallback;
}

export const rangeLabel = (range: AgentScorecardRange): string => ({ session: "Session", "24h": "24H", "7d": "7D", all: "All" })[range];

export const rangeHint = (range: AgentScorecardRange): string =>
  ({
    session: "Proposals made since this desk started",
    "24h": "Proposals made in the last 24 hours",
    "7d": "Proposals made in the last 7 days",
    all: "Every proposal the desk still holds (the last 300 decided ones)",
  })[range];

export const modeLabel = (mode: AgentScorecardMode): string => (mode === "live" ? "Live" : "Paper");

/** The route of the card; the range and the mode are the core's words. */
export function scorecardUrl(range: AgentScorecardRange, mode: AgentScorecardMode): string {
  return `/api/proposals/scorecard?range=${range}&mode=${mode}`;
}

// ---- reading the core's answer

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const num = (value: unknown, fallback = 0): number => (finite(value) ? value : fallback);
const orNull = (value: unknown): number | null => (finite(value) ? value : null);
const obj = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? cleanText(value, 240) : null);

const measure = (raw: unknown): AgentMeasure => {
  const m = obj(raw);
  return { n: num(m.n), usd: orNull(m.usd), bps: orNull(m.bps), notional: num(m.notional) };
};

const spread = (raw: unknown): AgentSpread => {
  const s = obj(raw);
  return { n: num(s.n), median_ms: orNull(s.median_ms), p90_ms: orNull(s.p90_ms) };
};

const horizon = (raw: unknown): AgentHorizon => {
  const h = obj(raw);
  return { measured: num(h.measured), waiting: num(h.waiting), unknown: num(h.unknown), pnl_usd: orNull(h.pnl_usd), bps: orNull(h.bps), why: text(h.why) };
};

const shadowSum = (raw: unknown): AgentShadowSum => {
  const s = obj(raw);
  return { count: num(s.count), h30s: horizon(s.h30s), h5m: horizon(s.h5m) };
};

const counts = (raw: unknown): AgentCounts => {
  const c = obj(raw);
  return {
    proposed: num(c.proposed),
    pending: num(c.pending),
    confirmed_desk: num(c.confirmed_desk),
    confirmed_auto: num(c.confirmed_auto),
    executed: num(c.executed),
    failed: num(c.failed),
    rejected: num(c.rejected),
    expired: num(c.expired),
    cancelled: num(c.cancelled),
    refused_limits: num(c.refused_limits),
  };
};

const executed = (raw: unknown): AgentExecuted => {
  const x = obj(raw);
  const open = obj(x.open);
  return {
    proposals: num(x.proposals),
    with_fills: num(x.with_fills),
    size_usd: num(x.size_usd),
    filled_usd: num(x.filled_usd),
    fill_ratio: orNull(x.fill_ratio),
    volume_usd: num(x.volume_usd),
    fees_usd: num(x.fees_usd),
    builder_fee_usd: num(x.builder_fee_usd),
    realized_usd: orNull(x.realized_usd),
    pnl_usd: orNull(x.pnl_usd),
    pnl_why: text(x.pnl_why),
    open: { proposals: num(open.proposals), usd_at_entry: num(open.usd_at_entry), mark_usd: orNull(open.mark_usd), closed_elsewhere_usd: num(open.closed_elsewhere_usd), closed_by_own_exit_usd: num(open.closed_by_own_exit_usd), why: text(open.why) },
    net_usd: orNull(x.net_usd),
    markout_5s: measure(x.markout_5s),
    markout_30s: measure(x.markout_30s),
    slippage_vs_mid: measure(x.slippage_vs_mid),
    slippage_vs_limit: measure(x.slippage_vs_limit),
  };
};

/** One row of the core as an agent's row, or null when it has no name (a row the page cannot draw is dropped, never half-drawn). */
export function readRow(raw: unknown): AgentRow | null {
  const r = obj(raw);
  const label = cleanText(r.label, CLIENT_MAX + 8);
  if (label === "") return null;
  const shadow = obj(r.shadow);
  return {
    key: typeof r.key === "string" && r.key !== "" ? r.key : label,
    label,
    source: cleanText(r.source, 12) || "mcp",
    client: cleanText(r.client, CLIENT_MAX),
    first_ms: orNull(r.first_ms),
    last_ms: orNull(r.last_ms),
    counts: counts(r.counts),
    confirm_ms: spread(r.confirm_ms),
    reject_ms: spread(r.reject_ms),
    executed: executed(r.executed),
    shadow: { all: shadowSum(shadow.all), rejected: shadowSum(shadow.rejected) },
  };
}

/** The answer of the route as the page keeps it; null for an answer that is not a card (a core of 1.2.2 has none). */
export function readScorecard(raw: unknown): AgentScorecardFeed | null {
  const d = obj(raw);
  if (!Array.isArray(d.rows)) return null;
  const store = obj(d.store);
  return {
    mode: parseMode(d.mode),
    network: cleanText(d.network, 16) || "mainnet",
    range: parseRange(d.range),
    since_ms: num(d.since_ms),
    now_ms: num(d.now_ms),
    truncated: d.truncated === true,
    store: { kept: num(store.kept), limit: num(store.limit, 300), full: store.full === true, oldest_ms: orNull(store.oldest_ms) },
    marks_available: d.marks_available !== false,
    rows: d.rows.map(readRow).filter((row): row is AgentRow => row !== null),
  };
}

// ---- ordering

export type SortKey = "proposed" | "pnl" | "volume" | "name";
export interface Sort {
  key: SortKey;
  /** 1 largest first (a name: A to Z), -1 the other way */
  dir: 1 | -1;
}

export const DEFAULT_SORT: Sort = { key: "proposed", dir: 1 };

/** What a row is ordered by; null for a number that is not known. */
function sortValue(row: AgentRow, key: SortKey): number | string | null {
  switch (key) {
    case "proposed":
      return row.counts.proposed;
    case "pnl":
      // the headline figure: realized after fees (what is open is marked apart)
      return row.executed.pnl_usd;
    case "volume":
      return row.executed.volume_usd;
    default:
      return row.label.toLowerCase();
  }
}

/**
 * The rows in the order asked for. A row without the number (a P&L nobody can know yet) goes last whichever way the column is turned: it is
 * not the smallest, it is unknown. Ties keep the busiest agent first, then the name.
 */
export function sortRows(rows: readonly AgentRow[], sort: Sort = DEFAULT_SORT): AgentRow[] {
  return [...rows].sort((a, b) => {
    const x = sortValue(a, sort.key);
    const y = sortValue(b, sort.key);
    if (x === null || y === null) {
      if (x === y) return tieBreak(a, b);
      return x === null ? 1 : -1;
    }
    // ascending first, then turned to the column's natural order: names A to Z, numbers largest first
    const ascending = typeof x === "string" ? x.localeCompare(y as string) : x === y ? 0 : (x as number) > (y as number) ? 1 : -1;
    const order = ascending * (sort.key === "name" ? 1 : -1) * sort.dir;
    return order !== 0 ? order : tieBreak(a, b);
  });
}

function tieBreak(a: AgentRow, b: AgentRow): number {
  return b.counts.proposed - a.counts.proposed || a.label.localeCompare(b.label);
}

/** A click on a column header: the same column turns the order round, another one starts with its natural order. */
export function nextSort(sort: Sort, key: SortKey): Sort {
  if (sort.key === key) return { key, dir: sort.dir === 1 ? -1 : 1 };
  return { key, dir: 1 };
}

// ---- figures as text

export interface Cell {
  text: string;
  /** the text-colour class; a number that is not known is faint */
  tone: string;
  /** the tooltip: why the number is missing, or what it is */
  title: string;
  /** the number is not known */
  missing: boolean;
}

const FAINT = "text-fg-faint";
const PLAIN = "text-fg";

/** Dollars with a sign: cents, and a figure under half a cent that is not dust at four decimals (a first fill is worth that: -$0.0024, never +$0.00). */
export function usdText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return fmtPnlUsd(value, 2);
}

/** Dollars of a COST or a volume, no sign: cents, and four decimals for a fraction of a cent (a fee of $0.0060). */
export function plainUsdText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  return fmtUsd(value, abs > 0 && abs < 0.01 ? 4 : 2);
}

function dashCell(why: string): Cell {
  return { text: "—", tone: FAINT, title: why, missing: true };
}

/** A P&L figure: green above zero, red below, neutral at zero; a dash with its reason when it is not known. */
export function pnlCell(value: number | null | undefined, why: string | null | undefined, hint: string): Cell {
  if (value == null || !Number.isFinite(value)) return dashCell(why || "Not known yet");
  return { text: usdText(value), tone: pnlTone(value), title: hint, missing: false };
}

/** A figure with no good or bad in it (a volume, fees, a count of fills). */
export function plainCell(value: number | null | undefined, hint: string, why = "Not known yet"): Cell {
  if (value == null || !Number.isFinite(value)) return dashCell(why);
  return { text: plainUsdText(value), tone: PLAIN, title: hint, missing: false };
}

/** A COST (slippage): a gain is a negative cost. The sign is the cost's, so a negative figure is good and is green. */
export function costCell(m: AgentMeasure, why: string, hint: string): Cell {
  if (m.bps == null || m.usd == null) return dashCell(why);
  const tone = pnlTone(-m.usd);
  // said in words, not by a sign: a minus printed in green (a better price) breaks "red minus, green plus"
  const abs = Math.abs(m.bps);
  const word = Math.round(abs * 10) === 0 ? "" : m.bps < 0 ? "better by " : "worse by ";
  return { text: `${word}${fmtBps(abs, 1)} (${plainUsdText(Math.abs(m.usd))})`, tone, title: hint, missing: false };
}

/** A markout: positive is the price moving the fill's way, green; negative is adverse, red. */
export function markoutCell(m: AgentMeasure, why: string, hint: string): Cell {
  if (m.bps == null || m.usd == null) return dashCell(why);
  return { text: `${fmtSignedBps(m.bps, 1)} (${usdText(m.usd)})`, tone: pnlTone(m.usd), title: hint, missing: false };
}

export function ratioText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(value >= 0.9995 || value === 0 ? 0 : 1)}%`;
}

/** How long a decision took: tenths of a second under ten seconds, then minutes and seconds. */
export function decisionText(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
  return fmtSpan(ms);
}

export function spreadText(s: AgentSpread): string {
  return s.n === 0 || s.median_ms == null ? "—" : `${decisionText(s.median_ms)} median · ${decisionText(s.p90_ms)} p90`;
}

// ---- the words

export const NEVER_TRADES_LINE = "Reading this scorecard places nothing. An agent can only propose; a person places the order.";
export const SHADOW_LINE = "Shadow P&L ignores fees and slippage.";
export const ATTRIBUTION_LINE = "Only the fills of the order each proposal started (its exchange stop and the agent's own Chase Exit included) are counted. A position closed another way is not valued; what is still open is marked to market and kept apart.";

export const EMPTY_TITLE = "No agent has a row yet";
export const EMPTY_HINT = "An agent earns a row when it proposes an order. In Paper, switch on Auto-confirm so its proposals run; otherwise propose from the agent and confirm here.";

/** The line under the table about the store's bound. */
export function storeLine(feed: Pick<AgentScorecardFeed, "store" | "truncated" | "range">): string {
  const { kept, limit } = feed.store;
  const held = `The desk keeps the last ${limit} decided proposals (${kept} now).`;
  return feed.truncated ? `${held} The ${rangeLabel(feed.range)} range reaches back past them: older proposals are not counted.` : held;
}

/** The mode the card is of, in a sentence for the line above the table. */
export function modeLine(feed: Pick<AgentScorecardFeed, "mode" | "marks_available" | "network">, deskMode: AgentScorecardMode): string {
  const of = `${modeLabel(feed.mode)} on ${feed.network}`;
  if (feed.mode === deskMode) return `${of}: this desk's mode`;
  return `${of}: not this desk's mode, so open positions cannot be priced`;
}

// ---- the headline of a row and the full card

export interface Headline {
  name: string;
  proposed: number;
  /** confirmed by a person, then by the PAPER auto-confirm */
  confirmed: string;
  decided: string;
  /** realized after fees */
  pnl: Cell;
  /** what is still open, marked to market and labelled; null when nothing is open */
  open: Cell | null;
  volume: Cell;
}

/** The numbers of the collapsed row. */
export function headline(row: AgentRow): Headline {
  const c = row.counts;
  const x = row.executed;
  const nothing = "Nothing of this agent's has been filled yet";
  const open = x.open;
  return {
    name: row.label,
    proposed: c.proposed,
    confirmed: c.confirmed_auto > 0 ? `${c.confirmed_desk} + ${c.confirmed_auto} auto` : `${c.confirmed_desk}`,
    decided: `${c.rejected} rejected · ${c.expired + c.cancelled} lapsed`,
    // nothing filled yet: nothing made or lost and nothing traded, zeros in the faint ink (1.3.0: no dash in a row of the table)
    pnl: x.with_fills > 0 ? pnlCell(x.pnl_usd, x.pnl_why || nothing, "Realized after fees. What is still open is marked apart.") : { text: plainUsdText(0), tone: FAINT, title: nothing, missing: false },
    open:
      open.proposals === 0
        ? null
        : open.mark_usd == null
          ? { ...dashCell(open.why || "No current price to mark it with"), text: "open unpriced" }
          : { text: `open ${usdText(open.mark_usd)}`, tone: pnlTone(open.mark_usd), title: "Still open, marked to market against its entry price: not in the P&L next to it", missing: false },
    volume: x.with_fills > 0 ? plainCell(x.volume_usd, "Everything the agent's confirmed orders filled, entry and stop") : { text: plainUsdText(0), tone: FAINT, title: nothing, missing: false },
  };
}

export interface Line {
  label: string;
  cell: Cell;
  /** drawn a step in: a part of the line above it */
  sub?: boolean;
}

export interface Section {
  title: string;
  lines: Line[];
}

const line = (label: string, cell: Cell, sub = false): Line => ({ label, cell, sub });
const countCell = (n: number, hint: string): Cell => ({ text: String(n), tone: n > 0 ? PLAIN : FAINT, title: hint, missing: false });

/** The full card of an agent, section by section, every figure with its tone and its reason when it is missing. */
export function cardSections(row: AgentRow): Section[] {
  const c = row.counts;
  const x = row.executed;
  const noFills = "No fill of this agent's confirmed orders yet";
  const decisions: Section = {
    title: "Decisions",
    lines: [
      line("Proposed", countCell(c.proposed, "Proposals that entered the desk's queue")),
      line("Confirmed by you", countCell(c.confirmed_desk, "Confirmed at the desk. A guard of the desk may still have refused to start it (see Refused at confirm).")),
      line("Confirmed by auto-confirm", countCell(c.confirmed_auto, "Paper only: the desk confirmed it at once, nobody pressed anything")),
      line("Refused at confirm", countCell(c.failed, "You confirmed and a guard of the desk refused to start it: stale data, Tilt Guard, the $10 minimum, 1-click locked…"), true),
      line("Rejected", countCell(c.rejected, "You rejected it")),
      line("Expired", countCell(c.expired, "Nobody decided before its time ran out")),
      line("Cancelled", countCell(c.cancelled, "PAUSE BOTS, CANCEL ALL, FLATTEN ALL or the desk stopping took it out of the queue")),
      line("Refused by a limit", countCell(c.refused_limits, "The desk's limits refused it before it entered the queue (per proposal, per hour, waiting, one per market)")),
      line("Time to confirm", spreadCell(row.confirm_ms, "How long between the proposal and the confirm")),
      line("Time to reject", spreadCell(row.reject_ms, "How long between the proposal and the reject")),
    ],
  };
  const open = x.open;
  const openCell: Cell =
    open.proposals === 0
      ? { text: "none", tone: FAINT, title: "Nothing of this agent's is still open", missing: false }
      : open.mark_usd == null
        ? dashCell(open.why || "No current price to mark it with")
        : { text: usdText(open.mark_usd), tone: pnlTone(open.mark_usd), title: "What is still open from this agent's orders, marked to market against its entry price, no fees. Kept apart from the realized P&L.", missing: false };
  const executedSection: Section = {
    title: "Executed",
    lines: [
      line("Orders started", countCell(x.proposals, "Proposals the desk started after a confirm")),
      line("Volume", x.with_fills > 0 ? plainCell(x.volume_usd, "Every fill of the agent's orders, entry and stop") : dashCell(noFills)),
      line("Filled of proposed", x.fill_ratio == null ? dashCell("Nothing was executed") : { text: ratioText(x.fill_ratio), tone: PLAIN, title: `Filled ${plainUsdText(x.filled_usd)} of ${plainUsdText(x.size_usd)} proposed (a task still working is counted so far)`, missing: false }),
      line("Fees", x.with_fills > 0 ? plainCell(x.fees_usd, `Everything paid on these fills, KERF's builder fee (${plainUsdText(x.builder_fee_usd)}) included`) : dashCell(noFills)),
      line("Realized", pnlCell(x.realized_usd, x.pnl_why, "What the agent's own closing fills realized (its exchange stop, a Chase Exit), before fees")),
      line("P&L after fees", pnlCell(x.pnl_usd, x.pnl_why, "Realized minus fees")),
      line("Open (marked)", openCell, true),
      line("Closed by its own exit", closedCell(open.closed_by_own_exit_usd, "The part of this agent's entries that its own Chase Exit proposals closed, at the entry price. Those exits' fills and realized P&L are in the figures above: this is not a gap, only how much of the position the agent itself took off.")),
      line("Closed elsewhere", closedCell(open.closed_elsewhere_usd, "The part of this agent's entries that left the position by an order that is not the agent's: your click, a rule, another agent's proposal. It is not valued here, and no price is invented for it.")),
      line("Net with open", pnlCell(x.net_usd, x.pnl_usd == null ? x.pnl_why : open.why, "P&L after fees plus what is open, marked to market"), true),
      line("Markout +5 s", markoutCell(x.markout_5s, "No fill has been measured at +5 s yet", "How the mid moved in the fill's favour 5 s after each fill (positive: your way), weighted by size")),
      line("Markout +30 s", markoutCell(x.markout_30s, "No fill has been measured at +30 s yet", "The same 30 s after each fill")),
      line("Slippage vs mid", costCell(x.slippage_vs_mid, "No fill yet, or the desk kept no mid for the proposal", "A cost against the mid when it was proposed: positive is worse, a negative figure is a better price"), true),
      line("Slippage vs limit", costCell(x.slippage_vs_limit, "Only limit proposals name a price", "A cost against the limit price the proposal named: a post-only fill is never worse than it"), true),
    ],
  };
  return [decisions, executedSection, shadowSection(row)];
}

/** A part of the position that was closed some way, at the entry price: "none" when nothing was. */
function closedCell(usd: number, hint: string): Cell {
  return usd > 0 ? { text: plainUsdText(usd), tone: PLAIN, title: hint, missing: false } : { text: "none", tone: FAINT, title: hint, missing: false };
}

function spreadCell(s: AgentSpread, hint: string): Cell {
  return s.n === 0 ? dashCell("None decided yet") : { text: spreadText(s), tone: PLAIN, title: hint, missing: false };
}

const horizonCell = (h: AgentHorizon, hint: string): Cell => (h.pnl_usd == null ? dashCell(h.why || "Not measured") : { text: `${usdText(h.pnl_usd)}${h.bps != null ? ` (${fmtSignedBps(h.bps, 0)})` : ""}`, tone: pnlTone(h.pnl_usd), title: hint, missing: false });

/** What was not executed, valued as if it had been filled at the mid at the decision. */
export function shadowSection(row: AgentRow): Section {
  const r = row.shadow.rejected;
  const a = row.shadow.all;
  const hint = (when: string, of: string) => `Had the ${of} proposals been filled at the mid when they were decided, their mark-to-market ${when} later. ${SHADOW_LINE}`;
  return {
    title: "Not executed (shadow)",
    lines: [
      line("Rejected, +30 s", horizonCell(r.h30s, hint("30 s", "rejected"))),
      line("Rejected, +5 min", horizonCell(r.h5m, hint("5 min", "rejected"))),
      line("All not run, +30 s", horizonCell(a.h30s, hint("30 s", "rejected, expired and cancelled")), true),
      line("All not run, +5 min", horizonCell(a.h5m, hint("5 min", "rejected, expired and cancelled")), true),
    ],
  };
}

/** The unit of a horizon in the sentence "measured 3 of 5": how many of the proposals the number covers. */
export function shadowCoverage(s: AgentShadowSum, which: "h30s" | "h5m"): string {
  const h = s[which];
  const parts = [`${h.measured} of ${s.count} measured`];
  if (h.waiting > 0) parts.push(`${h.waiting} waiting`);
  if (h.unknown > 0) parts.push(`${h.unknown} without a price`);
  return parts.join(", ");
}

/** The bps of a plain cost, for a test or a tooltip. */
export const bpsText = (value: number | null | undefined): string => fmtBps(value);

/** The one-line summary the collapsed row's tooltip carries. */
export function rowTitle(row: AgentRow): string {
  const c = row.counts;
  return `${row.label}: ${c.proposed} proposed, ${c.confirmed_desk + c.confirmed_auto} confirmed, ${c.rejected} rejected, ${c.expired} expired, ${c.cancelled} cancelled, ${c.refused_limits} refused by a limit`;
}
