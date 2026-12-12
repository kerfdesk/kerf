// Agent proposals, the page's side (v1.2.3): an AI agent over MCP proposes one order, a person confirms or rejects it here. Everything the
// toast, the PROPOSALS tab, the keys and the Setup block decide is in this file as plain code, so it is tested on its own
// (tests/v123-proposals.test.mjs). No DOM and no React in here; the store that holds the page's part of it is proposalsStore.ts.
//
// The one rule of the surface: a confirm sends the proposal's id (and `double`) and nothing else. The page never rebuilds an order from
// what a toast says, and the agent's words (its name, its reason) are text: cleaned here, drawn as text, never as markup or a link.

// with its extension, so node --test loads this module as it is
import { fmtBps, fmtCountdown, fmtPx, fmtSizeUsd, fmtSpan, fmtUsd } from "./format.ts";
import type { Proposal, ProposalMethod, ProposalSettings, ProposalsFeed, ProposalStatus } from "./types";

// ---- text that is not ours

/** The most a reason holds (the core cuts at the same number and ends the text with an ellipsis). */
export const REASON_MAX = 280;
/** The most a source's name holds. */
export const CLIENT_MAX = 40;
/** The reason shown on the toast before "more": a few lines of the card, counted in characters so it is the same on every window. */
export const REASON_SHORT = 150;

// Control characters (C0 and C1), the line and paragraph separators, the zero-width and direction marks and the embedding / override /
// isolate controls (U+202A..202E, U+2066..2069: a right-to-left override turns "BUY" into "YUB" and moves what stands next to it), the
// word joiner family and the byte order mark. None of them is something a person types in a reason.
const hex = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;
const classOf = (ranges: readonly (readonly [number, number])[]) => new RegExp(`[${ranges.map(([lo, hi]) => (lo === hi ? hex(lo) : `${hex(lo)}-${hex(hi)}`)).join("")}]`, "g");
const INVISIBLE = classOf([[0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb]]);
// the spaces other than the plain one: no-break, ogham, en and em spaces and the rest, the narrow and the ideographic space
const ODD_SPACES = classOf([[0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]]);

/**
 * The text of an agent as it may be shown: invisible and control characters gone (a new line stays one), white space folded, at most `max`
 * characters with an ellipsis at the cut. The core cleans too; this is the page's own line of defence, for a core that does not.
 */
export function cleanText(value: unknown, max = REASON_MAX): string {
  if (typeof value !== "string") return "";
  const folded = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\t\u000b\u000c]/g, " ")
    .replace(INVISIBLE, (ch) => (ch === "\n" ? ch : ""))
    .replace(ODD_SPACES, " ")
    .replace(/ {2,}/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const chars = Array.from(folded);
  return chars.length <= max ? folded : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** The agent's name for the card: cleaned, never empty. */
export function sourceName(p: Pick<Proposal, "source" | "client" | "label">): string {
  const label = cleanText(p.label, CLIENT_MAX + 8);
  if (label) return label;
  const client = cleanText(p.client, CLIENT_MAX) || "unknown";
  return `${cleanText(p.source, 12) || "mcp"}:${client}`;
}

/** What the notice calls the source of a proposal: a strategy of KERF Script that proposes, or an AI agent. */
export function kindWord(p: Pick<Proposal, "source">): "Strategy" | "Agent" {
  return p.source === "script" ? "Strategy" : "Agent";
}

/** The reason as the card shows it: its short form, whether there is more, and the whole of it for the tooltip and the "more" button. */
export function reasonView(value: unknown): { short: string; full: string; more: boolean } {
  const full = cleanText(value, REASON_MAX);
  if (!full) return { short: "", full: "", more: false };
  const lines = full.split("\n");
  const chars = Array.from(full);
  if (chars.length <= REASON_SHORT && lines.length <= 3) return { short: full, full, more: false };
  const head = lines.slice(0, 3).join("\n");
  const cut = Array.from(head);
  const short = cut.length > REASON_SHORT ? `${cut.slice(0, REASON_SHORT - 1).join("").trimEnd()}…` : `${head}…`;
  return { short, full, more: true };
}

// ---- reading the core's push

const STATUSES: readonly ProposalStatus[] = ["pending", "executed", "failed", "rejected", "expired", "cancelled"];
const METHODS: readonly ProposalMethod[] = ["smart_maker", "limit", "chase_exit"];

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** One row of the core as a proposal, or null when it is not one (a row the page cannot draw is dropped, never half-drawn). */
export function readProposal(raw: unknown): Proposal | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id === "" || typeof row.coin !== "string") return null;
  if (row.side !== "buy" && row.side !== "sell") return null;
  if (!finite(row.size_usd) || !finite(row.created_ms) || !finite(row.expires_ms)) return null;
  const method = METHODS.includes(row.method as ProposalMethod) ? (row.method as ProposalMethod) : null;
  const status = STATUSES.includes(row.status as ProposalStatus) ? (row.status as ProposalStatus) : null;
  if (!method || !status) return null;
  return { ...(row as unknown as Proposal), method, status, warnings: Array.isArray(row.warnings) ? row.warnings.filter((w): w is string => typeof w === "string").slice(0, 6).map((w) => cleanText(w, 200)) : [] };
}

/** `state.proposals` (or the answer of the route) as the page keeps it; null for a core that sends none. Oldest pending first. */
export function readFeed(raw: unknown): ProposalsFeed | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const feed = raw as Record<string, unknown>;
  const rows = (value: unknown): Proposal[] => (Array.isArray(value) ? value.map(readProposal).filter((p): p is Proposal => p !== null) : []);
  return { ...(feed as unknown as ProposalsFeed), pending: orderPending(rows(feed.pending)), finished: rows(feed.finished) };
}

/** Oldest first: the proposal the keys act on is the first one. */
export function orderPending(list: readonly Proposal[]): Proposal[] {
  // a tie (two proposals in one tick) keeps the core's order: it lists them as they came
  return [...list].sort((a, b) => a.created_ms - b.created_ms);
}

/** The proposal Confirm and Reject act on: the oldest one waiting. */
export function nextPending(feed: Pick<ProposalsFeed, "pending"> | null | undefined): Proposal | null {
  return feed && feed.pending.length > 0 ? orderPending(feed.pending)[0] : null;
}

// ---- the words of a card

export const sideWord = (p: Pick<Proposal, "side">): "BUY" | "SELL" => (p.side === "buy" ? "BUY" : "SELL");

/** The method in plain words. */
export function methodWords(p: Pick<Proposal, "method" | "limit_px">): string {
  switch (p.method) {
    case "limit":
      return p.limit_px != null && finite(p.limit_px) ? `Limit at ${fmtPx(p.limit_px)}` : "Limit";
    case "chase_exit":
      return "Chase Exit";
    default:
      return "Smart Maker";
  }
}

/** What the method does, for the tooltip. */
export function methodHint(p: Pick<Proposal, "method">): string {
  switch (p.method) {
    case "limit":
      return "A post-only order at the agent's price, placed the way a click in the book places one. It needs 1-click trading unlocked.";
    case "chase_exit":
      return "A reduce-only order that follows the touch and closes part of the position. It never goes to market.";
    default:
      return "A Smart Maker: a post-only order that follows the touch, with the order form's usual settings.";
  }
}

/** The exchange stop the agent asks for, if any. */
export function stopWords(p: Pick<Proposal, "stop_px">): string | null {
  return p.stop_px != null && finite(p.stop_px) ? `Exchange stop at ${fmtPx(p.stop_px)}` : null;
}

/** The estimate's line: the fee of the method and what an order at market would cost; honest when the desk has no book for the market yet. */
export function estimateWords(p: Pick<Proposal, "estimate">): string {
  const e = p.estimate;
  if (!e || e.available === false || !finite(e.fee_bps)) return "No estimate yet: the desk has no book for this market.";
  const fee = finite(e.fee_usd) ? `${fmtUsd(e.fee_usd, e.fee_usd < 0.1 ? 4 : 2)} (${fmtBps(e.fee_bps)})` : fmtBps(e.fee_bps);
  const slip = finite(e.slippage_bps) ? fmtBps(e.slippage_bps) : "none";
  return `Fee ${fee} · slippage ${slip}`;
}

/** The rest of the estimate, for its tooltip: what an order at market of this size would cost now, and how the numbers are made. */
export function estimateTitle(p: Pick<Proposal, "estimate">): string {
  const e = p.estimate;
  if (!e || e.available === false) return e?.note ?? "The desk starts following this market with the proposal; the estimate comes with the book.";
  const market = finite(e.market_cost_bps) ? `An order at market of this size would cost about ${fmtBps(e.market_cost_bps)} now (slippage ${finite(e.market_slippage_bps) ? fmtBps(e.market_slippage_bps) : "unknown"}). ` : "";
  return `${market}A passive order rests at its price: no slippage, and no promise of a fill. The fee is the maker rate plus KERF's builder fee.`;
}

// ---- the countdown

/** How far the page may count by itself past the last push, ms: the core pushes four times a second, so past this the page does not guess. */
export const EXTRAPOLATE_MAX_MS = 1000;

/**
 * The core's clock now, as far as the page knows it: the `now` of the last push plus the time since it arrived, but never more than a
 * second of it (a core whose clock stands still, or a push that did not come, is not counted past).
 */
export function coreNow(pushNow: number, sincePushMs: number): number {
  return pushNow + Math.max(0, Math.min(sincePushMs, EXTRAPOLATE_MAX_MS));
}

export interface Countdown {
  left_ms: number;
  /** 1 at the start, 0 at the end: the bar */
  fraction: number;
  text: string;
  expired: boolean;
}

export function countdownOf(p: Pick<Proposal, "created_ms" | "expires_ms" | "ttl_s">, now: number): Countdown {
  const total = Math.max(1, p.expires_ms - p.created_ms || (p.ttl_s ?? 45) * 1000);
  const left = Math.max(0, p.expires_ms - now);
  return { left_ms: left, fraction: Math.min(1, left / total), text: left <= 0 ? "expired" : fmtCountdown(left), expired: left <= 0 };
}

// ---- Confirm: when it may go, and the double confirm

/** A proposal above the double-confirm size needs the key (or the button) twice within this time, ms. */
export const DOUBLE_WINDOW_MS = 3000;

export interface Armed {
  id: string;
  until: number;
}

/** Whether the proposal's first press is still waiting for its second. */
export function isArmed(armed: Armed | null, id: string, now: number): boolean {
  return armed !== null && armed.id === id && now < armed.until;
}

/**
 * What a press of Confirm does. A proposal that needs two confirmations is only armed by the first press (and the arming lapses after
 * `DOUBLE_WINDOW_MS`); the second, inside the window, sends with `double`. Any other proposal is sent at once, without it.
 */
export function pressConfirm(armed: Armed | null, p: Pick<Proposal, "id" | "needs_double_confirm">, now: number): { act: "arm"; armed: Armed } | { act: "send"; double: boolean; armed: null } {
  if (!p.needs_double_confirm) return { act: "send", double: false, armed: null };
  if (isArmed(armed, p.id, now)) return { act: "send", double: true, armed: null };
  return { act: "arm", armed: { id: p.id, until: now + DOUBLE_WINDOW_MS } };
}

/** What Confirm needs to know of the desk. */
export interface ConfirmContext {
  now: number;
  /** PAUSE BOTS is on (`feed.bots_paused`) */
  botsPaused: boolean;
  /** another window holds the control */
  viewOnly: boolean;
  /** the market's data cannot be trusted right now */
  stale: boolean;
  /** 1-click trading is unlocked (a limit order goes through it); undefined: not known */
  oneClick: boolean | undefined;
  /** a request for this proposal is on its way */
  busy: boolean;
}

/**
 * Why Confirm cannot be pressed now, or null. The reasons are the ones the desk would refuse the confirm with anyway, so the person is
 * told before the press and the proposal is not spent on a refusal (a confirm the desk refuses makes the proposal `failed` for good).
 */
export function confirmBlock(p: Pick<Proposal, "coin" | "name" | "method" | "expires_ms" | "created_ms" | "ttl_s" | "status">, ctx: ConfirmContext): string | null {
  if (p.status !== "pending") return "Already decided";
  if (countdownOf(p, ctx.now).expired) return "Expired";
  if (ctx.busy) return "Sending";
  if (ctx.viewOnly) return "View-only window: take control to confirm";
  if (ctx.botsPaused) return "PAUSE BOTS is on: resume the bots first";
  if (ctx.stale) return `Market data for ${p.name || p.coin} is stale`;
  if (p.method === "limit" && ctx.oneClick === false) return "1-click trading is locked: a limit order needs it unlocked";
  return null;
}

/** The label of the Confirm button in each state. */
export function confirmLabel(p: Pick<Proposal, "size_usd">, armed: boolean, busy: boolean): string {
  if (busy) return "Sending...";
  return armed ? `Press again to confirm ${fmtSizeUsd(p.size_usd)}` : "Confirm";
}

// ---- the keys

/** The state of the Confirm key: the binding, and whether the Execution hotkeys switch lets it fire (the Reject key never waits for the switch). */
export function confirmKeyState(binding: string, execOn: boolean): { shown: string; live: boolean } {
  return { shown: binding, live: binding !== "" && execOn };
}

/** The line under the buttons when the Confirm key is not live. */
export function keysOffNote(binding: string, execOn: boolean): string | null {
  if (!binding) return "Confirm has no key. Bind one in Setup.";
  if (!execOn) return "Confirm by key is off. Turn on Execution hotkeys in Setup.";
  return null;
}

// ---- what the deck holds: the cards, and what has just left

/** How long the line of an outcome stays after the proposal has left the queue, ms. */
export const RESULT_MS = 6000;
export const RESULT_MS_BAD = 8000;
/** A full card for the oldest, a line each for the next ones, and a "+N" for the rest. */
export const DECK_LINES = 2;
export const RESULT_LINES = 2;

export interface Leaving {
  id: string;
  proposal: Proposal;
  since: number;
}

/** What the page remembers between two pushes of the core to tell what became of the proposals it showed. */
export interface Track {
  /** the pending proposals of the last push, by id */
  pending: Map<string, Proposal>;
  /** the finished ids that were there when the page began to watch (they are history, no notice) */
  known: Set<string>;
  /** false until the first push has been read */
  started: boolean;
  leaving: Leaving[];
}

export const emptyTrack = (): Track => ({ pending: new Map(), known: new Set(), started: false, leaving: [] });

/** A proposal that is gone from the queue without a final row (the page's list of finished is the last 20): said as what it most likely was. */
function vanished(p: Proposal, now: number): Proposal {
  const expired = now >= p.expires_ms;
  return { ...p, status: expired ? "expired" : "cancelled", status_reason: expired ? `not decided within ${p.ttl_s ?? 45} s` : "left the queue" };
}

/**
 * The next state of the page's memory after a push. A proposal that was waiting and is not now leaves with its final row (found in
 * `finished`), a proposal that is finished and that the page never saw (an auto-confirmed one in PAPER) comes as a line too. The first push
 * only sets the baseline: what finished before the page was open is no news. `now` is the core's clock of that push.
 */
export function trackFeed(prev: Track, feed: ProposalsFeed | null, now: number): Track {
  if (!feed) return prev;
  const finishedById = new Map(feed.finished.map((p) => [p.id, p]));
  const pendingNow = new Map(feed.pending.map((p) => [p.id, p]));
  const leaving = prev.leaving.filter((l) => !pendingNow.has(l.id));
  const known = new Set(prev.known);
  if (prev.started) {
    for (const [id, was] of prev.pending) {
      if (pendingNow.has(id) || leaving.some((l) => l.id === id)) continue;
      leaving.unshift({ id, proposal: finishedById.get(id) ?? vanished(was, now), since: now });
      known.add(id);
    }
    for (const p of feed.finished) {
      if (known.has(p.id) || prev.pending.has(p.id) || leaving.some((l) => l.id === p.id)) continue;
      known.add(p.id);
      // finished and never waiting here: the PAPER auto-confirm, or a decision made in another window
      if (p.status === "executed" || p.status === "failed") leaving.unshift({ id: p.id, proposal: p, since: now });
    }
  } else {
    for (const p of feed.finished) known.add(p.id);
  }
  return { pending: pendingNow, known, started: true, leaving: leaving.slice(0, 12) };
}

/** The outcome lines that are still to be shown at `now` (a bad outcome stays a little longer). */
export function liveLeaving(track: Track, now: number): Leaving[] {
  return track.leaving.filter((l) => now - l.since < (isBad(l.proposal.status) ? RESULT_MS_BAD : RESULT_MS));
}

export const isBad = (status: ProposalStatus): boolean => status === "failed" || status === "expired" || status === "cancelled";

export interface Deck {
  /** the card the keys act on */
  full: Proposal | null;
  /** the next ones, one line each */
  lines: Proposal[];
  /** how many more wait, not shown */
  more: number;
  /** outcomes that have just left, newest first */
  results: Leaving[];
  /** outcomes not shown */
  resultsMore: number;
}

export function deckOf(pending: readonly Proposal[], leaving: readonly Leaving[]): Deck {
  const ordered = orderPending(pending);
  const shown = ordered.slice(1, 1 + DECK_LINES);
  return { full: ordered[0] ?? null, lines: shown, more: Math.max(0, ordered.length - 1 - shown.length), results: leaving.slice(0, RESULT_LINES), resultsMore: Math.max(0, leaving.length - RESULT_LINES) };
}

// ---- what became of it

export type Tone = "ok" | "warn" | "info" | "error";

/** The line of an outcome: what the desk did with the proposal, in the words of the Execution Log where it has them. */
export function resultOf(p: Proposal): { text: string; tone: Tone } {
  const reason = cleanText(p.status_reason, 160);
  switch (p.status) {
    case "executed": {
      const label = cleanText(p.execution?.task_label, 40);
      const what = p.method === "smart_maker" ? "Smart Maker started" : p.method === "chase_exit" ? "Chase Exit started" : "Limit order placed";
      const by = p.decided_by === "auto_paper" ? " (auto-confirmed in PAPER)" : "";
      return { text: `${what}${label ? ` · ${label}` : ""}${by}`, tone: "ok" };
    }
    case "failed":
      return { text: `Not started: ${reason || "the desk refused it"}`, tone: "error" };
    case "rejected":
      return { text: "Rejected", tone: "info" };
    case "expired":
      return { text: `Expired: ${reason || "not decided in time"}`, tone: "warn" };
    case "cancelled":
      return { text: `Cancelled: ${reason.replace(/^cancelled\s*/i, "") || "by the desk"}`, tone: "warn" };
    default:
      return { text: "Waiting", tone: "info" };
  }
}

/** What it became, for a row of the history: the task, the order, or why it was refused. */
export function becameOf(p: Proposal): string {
  switch (p.status) {
    case "executed": {
      const label = cleanText(p.execution?.task_label, 40);
      if (label) return label;
      return p.execution?.cloid ? "1-click order" : "started";
    }
    case "failed":
      return cleanText(p.status_reason, 160) || "refused by the desk";
    case "rejected":
      return "rejected at the desk";
    case "expired":
    case "cancelled":
      return cleanText(p.status_reason, 160) || p.status;
    default:
      return "";
  }
}

/** The time it took to decide, "12 s" / "3.4 s"; empty while it waits or when the core gave none. */
export function decisionTime(p: Pick<Proposal, "time_to_decision_ms" | "created_ms" | "decided_ms">): string {
  const ms = finite(p.time_to_decision_ms) ? p.time_to_decision_ms : finite(p.decided_ms) ? p.decided_ms - p.created_ms : null;
  if (ms === null || ms < 0) return "";
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : fmtSpan(ms);
}

/** The status as a word of the table. */
export const STATUS_WORD: Record<ProposalStatus, string> = { pending: "waiting", executed: "started", failed: "refused", rejected: "rejected", expired: "expired", cancelled: "cancelled" };

// ---- the history table

export interface HistoryFilter {
  source: string;
  status: string;
}

export const NO_FILTER: HistoryFilter = { source: "all", status: "all" };

/** The sources the history can be filtered by: what is in it, by the name the agent gave. */
export function sourceChoices(rows: readonly Proposal[]): { value: string; label: string }[] {
  const names = [...new Set(rows.map((p) => sourceName(p)))].sort();
  return [{ value: "all", label: "All sources" }, ...names.map((name) => ({ value: name, label: name }))];
}

export const STATUS_CHOICES: { value: string; label: string }[] = [
  { value: "all", label: "All outcomes" },
  { value: "executed", label: "Started" },
  { value: "failed", label: "Refused" },
  { value: "rejected", label: "Rejected" },
  { value: "expired", label: "Expired" },
  { value: "cancelled", label: "Cancelled" },
];

export function filterHistory(rows: readonly Proposal[], filter: HistoryFilter): Proposal[] {
  return rows.filter((p) => (filter.source === "all" || sourceName(p) === filter.source) && (filter.status === "all" || p.status === filter.status));
}

// ---- the settings

export const RANGES = {
  max_usd_per_proposal: { min: 10, max: 100_000, unit: "$" },
  max_usd_per_hour: { min: 10, max: 1_000_000, unit: "$" },
  max_pending: { min: 1, max: 50, unit: "" },
  double_confirm_usd: { min: 1, max: 1_000_000, unit: "$" },
  ttl_default_s: { min: 5, max: 300, unit: "s" },
} as const;

export type LimitKey = keyof typeof RANGES;

/** What each limit does, its bounds and its default, as the tooltip of its field says it (the bounds are RANGES, the core's own). */
export function limitHelp(key: LimitKey): string {
  const { min, max, unit } = RANGES[key];
  const num = (value: number) => value.toLocaleString("en-US");
  const money = (value: number) => "$" + num(value);
  switch (key) {
    case "max_usd_per_proposal":
      return `Most per proposal: the largest size one proposal may have. A larger one is refused when the agent proposes it and never reaches you. A close of a position (Chase Exit) is not held to it. From ${money(min)} to ${money(max)}, $100 by default; not above the limit per hour.`;
    case "max_usd_per_hour":
      return `Most per hour: what proposals may add up to in a rolling hour (rejected ones and closes do not count). One that would pass it is refused. From ${money(min)} to ${money(max)}, $500 by default; not below the limit per proposal.`;
    case "max_pending":
      return `Most waiting: how many proposals may wait for your decision at once. One more is refused. A whole number from ${num(min)} to ${num(max)}, 10 by default.`;
    case "double_confirm_usd":
      return `Two presses above: a proposal larger than this needs a second confirm, within 3 seconds of the first. From ${money(min)} to ${money(max)}; half the limit per proposal by default.`;
    case "ttl_default_s":
      return `Waits for you: how long a proposal waits for your decision when the agent names no time, then it expires and nothing is sent. A whole number of ${unit === "s" ? "seconds" : unit} from ${num(min)} to ${num(max)}, 45 by default. An agent's own time wins.`;
  }
}

/** What is wrong with a typed value of a limit (the core's ranges), or null. */
export function limitProblem(key: LimitKey, text: string, settings?: Pick<ProposalSettings, "max_usd_per_proposal" | "max_usd_per_hour">): string | null {
  const range = RANGES[key];
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isFinite(value)) return "Enter a number.";
  if ((key === "max_pending" || key === "ttl_default_s") && !Number.isInteger(value)) return "Enter a whole number.";
  if (value < range.min || value > range.max) return `From ${range.min.toLocaleString("en-US")} to ${range.max.toLocaleString("en-US")}.`;
  if (key === "max_usd_per_hour" && settings && value < settings.max_usd_per_proposal) return "Not below the limit per proposal.";
  if (key === "max_usd_per_proposal" && settings && value > settings.max_usd_per_hour) return "Not above the limit per hour.";
  return null;
}

/** The Auto-confirm in PAPER switch: whether it is on, whether it can be used, and the words next to it. */
export function autoConfirmState(feed: Pick<ProposalsFeed, "mode" | "settings" | "auto_confirm_active"> | null, helloMode: string | null | undefined): { on: boolean; active: boolean; locked: boolean; note: string } {
  const mode = feed?.mode ?? (helloMode === "live" ? "live" : "paper");
  const on = feed?.settings?.auto_confirm_paper === true;
  const locked = mode === "live";
  const active = feed?.auto_confirm_active ?? (on && !locked);
  if (locked) return { on, active: false, locked, note: on ? "Never in LIVE: this desk is LIVE, so every proposal waits for you. The switch applies again in PAPER." : "Never in LIVE: every proposal waits for you." };
  return { on, active, locked, note: on ? "On: in PAPER an agent's proposal is confirmed at once, with no one pressing anything. Simulated fills only." : "Off: every proposal waits for you." };
}

/**
 * Whether the header wears the AUTO-CONFIRM chip: the core says it is active, and the desk is not LIVE. The core holds the rule (it reads its own
 * mode when it confirms); the page does not show a chip that a LIVE desk could never have.
 */
export function autoConfirmChipOn(feed: Pick<ProposalsFeed, "mode" | "auto_confirm_active"> | null | undefined, helloMode: string | null | undefined): boolean {
  return feed?.auto_confirm_active === true && modeOf(feed, helloMode) !== "live";
}

/** Why proposals are off for the agent, from the MCP settings: null when an agent may propose. */
export function proposalsOffReason(mcp: { enabled: boolean; read_only: boolean } | null | undefined): string | null {
  if (!mcp) return null;
  if (!mcp.enabled) return "The MCP server is off, so no agent can reach the desk.";
  if (mcp.read_only) return "Read-only is on: an agent can read the desk but cannot propose. Switch Read-only off above to let it propose.";
  return null;
}

/** The mode of the desk for these words: the core's, else the hello's. */
export function modeOf(feed: Pick<ProposalsFeed, "mode"> | null | undefined, helloMode: string | null | undefined): "paper" | "live" | null {
  if (feed?.mode === "live" || feed?.mode === "paper") return feed.mode;
  return helloMode === "live" ? "live" : helloMode === "paper" ? "paper" : null;
}

// ---- refusals of the confirm

/** The code in front of a refusal's words (`expired: ...`), or the code the route sent. */
export function refusalCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /(?:^|\n)(?:[A-Za-z ]+: )?(not_found|expired|not_pending|double_confirm_required|refused|bots_paused|flattening|view_only|shutting_down)\b/.exec(text);
  return match ? match[1] : "";
}

/** What a refused confirm or reject says, in the page's words. The guard's own words follow `refused`. */
export function refusalWords(code: string, text: string): { text: string; tone: Tone } {
  const words = cleanText(text.replace(/^[a-z_]+:\s*/, ""), 200);
  switch (code) {
    case "expired":
      return { text: "It expired before it was confirmed. Nothing was sent.", tone: "warn" };
    case "not_pending":
      return { text: "It was already decided. Nothing was sent.", tone: "info" };
    case "not_found":
      return { text: "The desk no longer has this proposal.", tone: "info" };
    case "bots_paused":
      return { text: "PAUSE BOTS is on: nothing was sent. Resume the bots first.", tone: "warn" };
    case "flattening":
      return { text: "The desk is flattening: nothing is confirmed until FLATTEN ALL is over, a few seconds. The proposal still waits: confirm it again then.", tone: "warn" };
    case "view_only":
      return { text: "Another window holds the control. Take control there, then confirm.", tone: "warn" };
    case "shutting_down":
      return { text: "The desk is stopping. Nothing was sent.", tone: "warn" };
    case "double_confirm_required":
      return { text: "This size needs two confirmations: press Confirm again.", tone: "info" };
    case "refused":
      return { text: `Not started: ${words || "the desk refused it"}`, tone: "error" };
    default:
      return { text: words || "The desk did not take it.", tone: "error" };
  }
}

// ---- where the stack stands

/** A box on the page, px from the window's top left. */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The stack's width, px. */
export const STACK_WIDTH = 380;
/** The gap kept to a zone a toast may never lie on (the order entry, the positions panel, CANCEL ALL, FLATTEN ALL), px. */
export const KEEP_GAP = 8;

/** The share of a chart's plot, at its right end, that the stack keeps clear: where the last candle is, and the ones the eye needs beside it. */
export const LIVE_EDGE_SHARE = 0.12;
/** The width of a chart's price axis when the chart does not say how wide its plot is (src/chartView.ts `GUTTER`), px. */
export const PRICE_AXIS_WIDTH = 66;

/**
 * The live edge of a chart whose box (the plot and the price axis) is `chart`: the last `LIVE_EDGE_SHARE` of the plot and the whole axis, over the chart's
 * height. A person who decides on a proposal needs to see where the price is right now: the last candle and the price tag on the axis. `plot`: the plot's
 * width as the chart publishes it (`data-chart-pane-size`), null when it does not. The gap `placeStack` keeps to every zone is part of the band, not on top
 * of it: the stack's right edge may stand at the band's left edge.
 */
export function liveEdgeOf(chart: Rect, plot: number | null): Rect {
  const width = chart.right - chart.left;
  const pane = plot !== null && plot > 0 && plot < width ? plot : Math.max(0, width - PRICE_AXIS_WIDTH);
  return { left: Math.floor(chart.left + pane - pane * LIVE_EDGE_SHARE) + KEEP_GAP, top: chart.top, right: chart.right, bottom: chart.bottom };
}

const hits = (a: Rect, b: Rect, gap: number) => a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap;

const overlapArea = (a: Rect, b: Rect) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/**
 * Where a stack of `size` stands. The rule, in three steps:
 *  1. `keepouts` (the zones the other toasts keep off: the order entry, the markets list, the positions panel with its tabs, CANCEL ALL, FLATTEN ALL) are
 *     never touched, and the stack starts under the header and its banners, so it never lies on the header's buttons either;
 *  2. `controls` (every other button, field and tab on screen) are avoided where the page has room: the first clear place is taken, searching from the
 *     top centre down and then sideways. A place the stack already holds is kept while it is still clear (a card that jumped about under the pointer
 *     would be pressed by mistake). `clean: true`;
 *  3. where the page has no room clear of every control (a small window with the chart and a table open), the stack may cover PASSIVE content, the rows
 *     and chips of a table or a chart's own controls, and takes the place that covers the least of it (`clean: false`, `covers: "passive"`). It never
 *     covers what a person needs while a proposal waits: `needed` (the tab strips) is as untouchable as a keep-out zone. Only when even that leaves no
 *     place, the first place clear of the keep-out zones is taken (`covers: "needed"`). `null`: no place at all.
 */
export function placeStack(input: { size: { w: number; h: number }; viewport: { w: number; h: number }; top: number; keepouts: readonly Rect[]; controls: readonly Rect[]; needed?: readonly Rect[]; keep?: { left: number; top: number } | null }): { left: number; top: number; clean: boolean; covers?: "passive" | "needed" } | null {
  const { size, viewport, keepouts, controls } = input;
  const needed = input.needed ?? [];
  const box = (left: number, top: number): Rect => ({ left, top, right: left + size.w, bottom: top + size.h });
  const inside = (r: Rect) => r.left >= 4 && r.right <= viewport.w - 4 && r.bottom <= viewport.h - 4;
  const clearOf = (r: Rect, boxes: readonly Rect[], gap: number) => !boxes.some((other) => hits(r, other, gap));
  if (input.keep) {
    const r = box(input.keep.left, input.keep.top);
    if (inside(r) && clearOf(r, keepouts, KEEP_GAP) && clearOf(r, controls, 2)) return { ...input.keep, clean: true };
  }
  // the place it holds is kept too while it covers nothing a person needs (the stack that stood on passive content does not jump about under the pointer)
  const holds = input.keep ? box(input.keep.left, input.keep.top) : null;
  const heldPassive = input.keep && holds && inside(holds) && clearOf(holds, keepouts, KEEP_GAP) && clearOf(holds, needed, 2);
  const centre = Math.round((viewport.w - size.w) / 2);
  // the places to try across a row: the centre and steps from it, the window's edges, and the sides of every zone (a stack fits in the gap beside one)
  const found = new Set<number>([centre, 4, viewport.w - size.w - 4]);
  for (let step = 16; step < viewport.w; step += 16) found.add(centre - step).add(centre + step);
  for (const zone of keepouts) found.add(zone.left - KEEP_GAP - size.w).add(zone.right + KEEP_GAP);
  const lefts = [...found].sort((a, b) => Math.abs(a - centre) - Math.abs(b - centre));
  let fallback: { left: number; top: number } | null = null;
  let least: { left: number; top: number; area: number } | null = null;
  for (let top = Math.max(0, input.top); top + size.h <= viewport.h - 4; top += 8) {
    for (const left of lefts) {
      const r = box(left, top);
      if (!inside(r) || !clearOf(r, keepouts, KEEP_GAP)) continue;
      if (clearOf(r, controls, 2)) return { left, top, clean: true };
      if (clearOf(r, needed, 2)) {
        const area = controls.reduce((sum, c) => sum + overlapArea(r, c), 0);
        if (!least || area < least.area) least = { left, top, area };
      } else fallback ??= { left, top };
    }
  }
  if (heldPassive && input.keep) return { ...input.keep, clean: false, covers: "passive" };
  if (least) return { left: least.left, top: least.top, clean: false, covers: "passive" };
  return fallback ? { ...fallback, clean: false, covers: "needed" } : null;
}
