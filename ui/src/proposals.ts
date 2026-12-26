// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Agent proposals, the page's side (v1.2.3): an AI agent over MCP proposes one order, a person confirms or rejects it here. Everything the
// toast, the PROPOSALS tab, the keys and the Setup block decide is in this file as plain code, so it is tested on its own
// (tests/v123-proposals.test.mjs). No DOM and no React in here; the store that holds the page's part of it is proposalsStore.ts.
//
// The one rule of the surface: a confirm sends the proposal's id (and `double`) and nothing else. The page never rebuilds an order from
// what a toast says, and the agent's words (its name, its reason) are text: cleaned here, drawn as text, never as markup or a link.

// with its extension, so node --test loads this module as it is
import {
  fmtFixed,
  fmtBps,
  fmtCountdown,
  fmtPx,
  fmtSizeUsd,
  fmtSpan,
  fmtUsd,
  pxAlone,
} from "./format.ts";
import type {
  Proposal,
  ProposalMethod,
  ProposalSettings,
  ProposalsFeed,
  ProposalStatus,
} from "./types";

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
const classOf = (ranges: readonly (readonly [number, number])[]) =>
  new RegExp(
    `[${ranges.map(([lo, hi]) => (lo === hi ? hex(lo) : `${hex(lo)}-${hex(hi)}`)).join("")}]`,
    "g",
  );
const INVISIBLE = classOf([
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x61c, 0x61c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
]);
// the spaces other than the plain one: no-break, ogham, en and em spaces and the rest, the narrow and the ideographic space
const ODD_SPACES = classOf([
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
]);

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
  return chars.length <= max
    ? folded
    : `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
}

/** The agent's name for the card: cleaned, never empty. */
export function sourceName(
  p: Pick<Proposal, "source" | "client" | "label">,
): string {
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
export function reasonView(value: unknown): {
  short: string;
  full: string;
  more: boolean;
} {
  const full = cleanText(value, REASON_MAX);
  if (!full) return { short: "", full: "", more: false };
  const lines = full.split("\n");
  const chars = Array.from(full);
  if (chars.length <= REASON_SHORT && lines.length <= 3)
    return { short: full, full, more: false };
  const head = lines.slice(0, 3).join("\n");
  const cut = Array.from(head);
  const short =
    cut.length > REASON_SHORT
      ? `${cut
          .slice(0, REASON_SHORT - 1)
          .join("")
          .trimEnd()}…`
      : `${head}…`;
  return { short, full, more: true };
}

// ---- reading the core's push

const STATUSES: readonly ProposalStatus[] = [
  "pending",
  "executed",
  "failed",
  "rejected",
  "expired",
  "cancelled",
];
const METHODS: readonly ProposalMethod[] = [
  "smart_maker",
  "limit",
  "chase_exit",
];

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** One row of the core as a proposal, or null when it is not one (a row the page cannot draw is dropped, never half-drawn). */
export function readProposal(raw: unknown): Proposal | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const row = raw as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    row.id === "" ||
    typeof row.coin !== "string"
  )
    return null;
  if (row.side !== "buy" && row.side !== "sell") return null;
  if (
    !finite(row.size_usd) ||
    !finite(row.created_ms) ||
    !finite(row.expires_ms)
  )
    return null;
  const method = METHODS.includes(row.method as ProposalMethod)
    ? (row.method as ProposalMethod)
    : null;
  const status = STATUSES.includes(row.status as ProposalStatus)
    ? (row.status as ProposalStatus)
    : null;
  if (!method || !status) return null;
  return {
    ...(row as unknown as Proposal),
    method,
    status,
    warnings: Array.isArray(row.warnings)
      ? row.warnings
          .filter((w): w is string => typeof w === "string")
          .slice(0, 6)
          .map((w) => cleanText(w, 200))
      : [],
  };
}

/** `state.proposals` (or the answer of the route) as the page keeps it; null for a core that sends none. Oldest pending first. */
export function readFeed(raw: unknown): ProposalsFeed | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const feed = raw as Record<string, unknown>;
  const rows = (value: unknown): Proposal[] =>
    Array.isArray(value)
      ? value.map(readProposal).filter((p): p is Proposal => p !== null)
      : [];
  return {
    ...(feed as unknown as ProposalsFeed),
    pending: orderPending(rows(feed.pending)),
    finished: rows(feed.finished),
  };
}

/** Oldest first: the proposal the keys act on is the first one. */
export function orderPending(list: readonly Proposal[]): Proposal[] {
  // a tie (two proposals in one tick) keeps the core's order: it lists them as they came
  return [...list].sort((a, b) => a.created_ms - b.created_ms);
}

/** The proposal Confirm and Reject act on: the oldest one waiting. */
export function nextPending(
  feed: Pick<ProposalsFeed, "pending"> | null | undefined,
): Proposal | null {
  return feed && feed.pending.length > 0 ? orderPending(feed.pending)[0] : null;
}

/** Where each waiting proposal stands on the page (0: the oldest, on top), and since when (the page's clock). */
export type Places = ReadonlyMap<string, { at: number; since: number }>;

/** How long a proposal stands in its place before a press on it counts: a person cannot have read it sooner. */
export const READ_MS = 700;

/** The places after a change of the queue: a proposal that has moved up, or has just come, is new where it stands. */
export function placesNext(
  places: Places,
  pending: readonly Pick<Proposal, "id" | "created_ms">[],
  now: number,
): Places {
  const next = new Map<string, { at: number; since: number }>();
  [...pending]
    .sort((a, b) => a.created_ms - b.created_ms)
    .forEach((p, at) => {
      const was = places.get(p.id);
      next.set(p.id, was && was.at === at ? was : { at, since: now });
    });
  return next;
}

/**
 * Whether a proposal has only just come to its place. A press of a key or of the mouse as the proposal a person was reading left the queue
 * would act on the one that took its place, unread.
 */
export function justCame(places: Places, id: string, now: number): boolean {
  const place = places.get(id);
  return place !== undefined && now - place.since < READ_MS;
}

/** What a key says when it does nothing for that reason. */
export const JUST_CAME =
  "The proposal on the screen has just changed: nothing was done. Read it and press again";

// ---- the words of a card

export const sideWord = (p: Pick<Proposal, "side">): "Buy" | "Sell" =>
  p.side === "buy" ? "Buy" : "Sell";

/** The seconds after which a Smart Maker of this urgency takes what is left at market. Null: it never does. */
function takesAfter(p: Pick<Proposal, "method" | "urgency">): number | null {
  if (p.method !== "smart_maker") return null;
  return p.urgency === "urgent" ? 15 : p.urgency === "normal" ? 60 : null;
}

/** The method in plain words, with the urgency of a Smart Maker that will not only wait. */
export function methodWords(
  p: Pick<Proposal, "method" | "limit_px" | "urgency">,
): string {
  switch (p.method) {
    case "limit":
      return p.limit_px != null && finite(p.limit_px)
        ? `Limit at ${pxAlone(fmtPx(p.limit_px))}`
        : "Limit";
    case "chase_exit":
      return "Chase Exit";
    default:
      return takesAfter(p) === null
        ? "Smart Maker"
        : `Smart Maker · ${p.urgency}`;
  }
}

/** When a Smart Maker stops waiting and pays the taker's fee: the agent asked for it, the person confirms it. Null: it never does. */
export function urgencyWords(
  p: Pick<Proposal, "method" | "urgency">,
): string | null {
  const s = takesAfter(p);
  if (s === null) return null;
  return `${p.urgency === "urgent" ? "Urgent" : "Normal urgency"}: turns into a market order after about ${s} s`;
}

/** What the method does, for the tooltip. */
export function methodHint(p: Pick<Proposal, "method" | "urgency">): string {
  const s = takesAfter(p);
  if (s !== null)
    return `A Smart Maker that rests at the best price for about ${s} s and then takes what is left at market, sooner if the price moves away.`;
  switch (p.method) {
    case "limit":
      return "A post-only order at the agent's price, placed the way a click in the book places one. It needs 1-click trading unlocked.";
    case "chase_exit":
      return "A reduce-only order that follows the touch and closes part of the position. It never goes to market.";
    default:
      return "A Smart Maker: a post-only order that follows the touch, with the order form's usual settings.";
  }
}

/** The exchange stop the agent asks for; an order that opens and brings none says "No stop". Null for one that only closes. */
export function stopWords(p: Pick<Proposal, "stop_px" | "method">): string | null {
  if (p.stop_px != null && finite(p.stop_px)) return `Exchange stop at ${pxAlone(fmtPx(p.stop_px))}`;
  return p.method === "chase_exit" ? null : NO_STOP;
}
export const NO_STOP = "No stop";

const WAY_NAME: Readonly<Record<string, string>> = {
  taker: "Market",
  smart_maker: "Smart Maker",
  twap: "TWAP",
};
const WAY_TITLE =
  "An estimate, not a quote, made from the book and the tape as they are now: the middle cost of the order sent this way (fees plus the price against the mid; half of such orders cost less) and the time within which half of them are done. The second sentence: what an order at market of the size would cost now.";

/** A cost as the ticket's line writes it (`costUsdText` of leanTicket.ts): cents, and tenths of a cent under ten cents. */
function wayMoney(usd: number): string {
  const abs = Math.abs(usd);
  const text = abs >= 0.095 || abs < 0.0005 ? abs.toFixed(2) : abs.toFixed(3);
  return `${usd < 0 && Number(text) > 0 ? "-" : ""}$${text}`;
}

/** The wait as the ticket's cards say it (`wayWaitText` of leanTicket.ts): "at once", "about 2 s", "about 25 s", "about 5 min"; null when it is not known. */
function wayWait(s: number | null | undefined): string | null {
  if (s == null || !finite(s)) return null;
  return s < 0.5 ? "at once" : s < 9.5 ? `about ${Math.max(1, Math.round(s))} s` : s < 90 ? `about ${Math.round(s / 5) * 5} s` : `about ${Math.round(s / 60)} min`;
}

/**
 * The line for the order a proposal asks for, in the words of the ticket's cards (L-19): "Smart Maker, about 25 s, costs $0.21. Market
 * costs $0.45." It said "Smart Maker ≈ $0.21 (0.4 bps) · ~25 s · 80% | taker $0.45": the same order under other names. The share of the
 * size and the chance of a fill are in the tooltip (`wayRest`). One that turns into a market order is counted as one, "Costs $0.45 if it is
 * taken at market, $0.21 if it fills first.": what the person confirms may cost that. Null without KERF's estimate.
 */
export function wayLine(
  p: Pick<Proposal, "way"> & Partial<Pick<Proposal, "method" | "urgency" | "size_usd">>,
): string | null {
  const way = p.way;
  if (!way || !finite(way.usd) || !finite(way.taker_usd)) return null;
  if (p.method && takesAfter({ method: p.method, urgency: p.urgency }) !== null) {
    return `Costs ${wayMoney(way.taker_usd)} if it is taken at market, ${wayMoney(way.usd)} if it fills first.`;
  }
  const name = WAY_NAME[way.way] ?? "Smart Maker";
  const wait = way.way === "taker" ? "at once" : wayWait(way.median_s);
  const mine = `${[name, wait].filter(Boolean).join(", ")}, costs ${wayMoney(way.usd)}.`;
  // an order at market is its own comparison
  return way.way === "taker" ? mine : `${mine} Market costs ${wayMoney(way.taker_usd)}.`;
}

/**
 * What the line leaves out, for its tooltip: the cost as a share of the order ("1.3 bps of the order"), and the chance of a complete fill
 * as a maker. Empty when the estimate has neither.
 */
export function wayRest(p: Parameters<typeof wayLine>[0]): string {
  const way = p.way;
  if (!way || !finite(way.usd) || !finite(way.taker_usd)) return "";
  const taken = p.method ? takesAfter({ method: p.method, urgency: p.urgency }) !== null : false;
  const parts: string[] = [];
  if (taken) {
    if (finite(p.size_usd) && p.size_usd > 0) parts.push(`At market: ${((way.taker_usd / p.size_usd) * 10_000).toFixed(1)} bps of the order.`);
  } else {
    if (way.bps != null && finite(way.bps)) parts.push(`${fmtFixed(way.bps, 1)} bps of the order.`);
    if (way.way !== "taker" && way.chance != null && finite(way.chance)) parts.push(`${Math.round(Math.max(0, Math.min(1, way.chance)) * 100)}% of such orders fill whole without taking.`);
  }
  return parts.join(" ");
}

/** The estimate's line: the fee of the method and what an order at market would cost; honest when the desk has no book for the market yet. */
export function estimateWords(p: Parameters<typeof wayLine>[0] & Pick<Proposal, "estimate">): string {
  const live = wayLine(p);
  if (live) return live;
  const e = p.estimate;
  if (!e || e.available === false || !finite(e.fee_bps))
    return "No estimate yet: the desk has no book for this market.";
  const fee = finite(e.fee_usd)
    ? `${fmtUsd(e.fee_usd, e.fee_usd < 0.1 ? 4 : 2)} (${fmtBps(e.fee_bps)})`
    : fmtBps(e.fee_bps);
  const slip = finite(e.slippage_bps) ? fmtBps(e.slippage_bps) : "none";
  return `Fee ${fee} · slippage ${slip}`;
}

/** The rest of the estimate, for its tooltip: what an order at market of this size would cost now, and how the numbers are made. */
export function estimateTitle(p: Parameters<typeof wayLine>[0] & Pick<Proposal, "estimate">): string {
  const takes = p.method ? takesAfter({ method: p.method, urgency: p.urgency }) : null;
  if (takes !== null && p.estimate?.available !== false)
    return `${wayRest(p)}${wayRest(p) ? "\n" : ""}An estimate, not a quote. The order rests at the best price first; what is left after about ${takes} s is taken at market, with the taker fee and the price of the book then. The first number counts all of it as taken now.`;
  if (wayLine(p)) return `${wayRest(p)}${wayRest(p) ? "\n" : ""}${WAY_TITLE}`;
  const e = p.estimate;
  if (!e || e.available === false)
    return (
      e?.note ??
      "The desk starts following this market with the proposal; the estimate comes with the book."
    );
  const market = finite(e.market_cost_bps)
    ? `An order at market of this size would cost about ${fmtBps(e.market_cost_bps)} now (slippage ${finite(e.market_slippage_bps) ? fmtBps(e.market_slippage_bps) : "unknown"}). `
    : "";
  return `${market}A passive order rests at its price: no slippage, and no promise of a fill. The fee is the maker rate; the order is yours once you confirm it, and carries no KERF fee.`;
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

export function countdownOf(
  p: Pick<Proposal, "created_ms" | "expires_ms" | "ttl_s">,
  now: number,
): Countdown {
  const total = Math.max(
    1,
    p.expires_ms - p.created_ms || (p.ttl_s ?? 45) * 1000,
  );
  const left = Math.max(0, p.expires_ms - now);
  return {
    left_ms: left,
    fraction: Math.min(1, left / total),
    text: left <= 0 ? "expired" : fmtCountdown(left),
    expired: left <= 0,
  };
}

// ---- Confirm: when it may go, and the double confirm

/** A proposal above the double-confirm size needs the key (or the button) twice within this time, ms. */
export const DOUBLE_WINDOW_MS = 3000;
/** ...and the second press not sooner than this after the first, ms: one double click is not two decisions. */
export const DOUBLE_GAP_MS = 500;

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
 * `DOUBLE_WINDOW_MS`); the second, inside the window and not sooner than `DOUBLE_GAP_MS`, sends with `double`. Any other proposal is sent at
 * once, without it.
 */
export function pressConfirm(
  armed: Armed | null,
  p: Pick<Proposal, "id" | "needs_double_confirm">,
  now: number,
):
  | { act: "arm"; armed: Armed }
  | { act: "wait" }
  | { act: "send"; double: boolean; armed: null } {
  if (!p.needs_double_confirm)
    return { act: "send", double: false, armed: null };
  if (armed && isArmed(armed, p.id, now))
    return armed.until - now > DOUBLE_WINDOW_MS - DOUBLE_GAP_MS
      ? { act: "wait" }
      : { act: "send", double: true, armed: null };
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
  /** it has only just come to its place on the page (`justCame`) */
  fresh?: boolean;
}

/** Why Confirm is off for a moment when a proposal comes: the button's title. */
export const READ_FIRST = "It has just come: read it first";

/**
 * Why Confirm cannot be pressed now, or null. The reasons are the ones the desk would refuse the confirm with anyway, so the person is
 * told before the press and the proposal is not spent on a refusal (a confirm the desk refuses makes the proposal `failed` for good).
 */
export function confirmBlock(
  p: Pick<
    Proposal,
    | "coin"
    | "name"
    | "method"
    | "expires_ms"
    | "created_ms"
    | "ttl_s"
    | "status"
  >,
  ctx: ConfirmContext,
): string | null {
  if (p.status !== "pending") return "Already decided";
  if (countdownOf(p, ctx.now).expired) return "Expired";
  if (ctx.busy) return "Sending";
  if (ctx.fresh) return READ_FIRST;
  if (ctx.viewOnly) return "View-only window: take control to confirm";
  if (ctx.botsPaused) return "PAUSE BOTS is on: resume the bots first";
  if (ctx.stale) return `Market data for ${p.name || p.coin} is stale`;
  if (p.method === "limit" && ctx.oneClick === false)
    return "1-click trading is locked: a limit order needs it unlocked";
  return null;
}

/** The label of the Confirm button in each state. */
export function confirmLabel(
  p: Pick<Proposal, "size_usd">,
  armed: boolean,
  busy: boolean,
): string {
  if (busy) return "Sending…";
  return armed ? `Press again to confirm ${fmtSizeUsd(p.size_usd)}` : "Confirm";
}

// ---- the keys

/** The state of the Confirm key: the binding, and whether the Execution hotkeys switch lets it fire (the Reject key never waits for the switch). */
export function confirmKeyState(
  binding: string,
  execOn: boolean,
): { shown: string; live: boolean } {
  return { shown: binding, live: binding !== "" && execOn };
}

/** The line under the buttons when the Confirm key is not live. */
export function keysOffNote(binding: string, execOn: boolean): string | null {
  if (!binding) return "Confirm has no key. Bind one in Setup.";
  if (!execOn)
    return "Confirm by key is off. Turn on Execution hotkeys in Setup.";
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

export const emptyTrack = (): Track => ({
  pending: new Map(),
  known: new Set(),
  started: false,
  leaving: [],
});

/** A proposal that is gone from the queue without a final row (the page's list of finished is the last 20): said as what it most likely was. */
function vanished(p: Proposal, now: number): Proposal {
  const expired = now >= p.expires_ms;
  return {
    ...p,
    status: expired ? "expired" : "cancelled",
    status_reason: expired
      ? `not decided within ${p.ttl_s ?? 45} s`
      : "left the queue",
  };
}

/**
 * The next state of the page's memory after a push. A proposal that was waiting and is not now leaves with its final row (found in
 * `finished`), a proposal that is finished and that the page never saw (an auto-confirmed one in PAPER) comes as a line too. The first push
 * only sets the baseline: what finished before the page was open is no news. `now` is the core's clock of that push.
 */
export function trackFeed(
  prev: Track,
  feed: ProposalsFeed | null,
  now: number,
): Track {
  if (!feed) return prev;
  const finishedById = new Map(feed.finished.map((p) => [p.id, p]));
  const pendingNow = new Map(feed.pending.map((p) => [p.id, p]));
  const leaving = prev.leaving.filter((l) => !pendingNow.has(l.id));
  const known = new Set(prev.known);
  if (prev.started) {
    for (const [id, was] of prev.pending) {
      if (pendingNow.has(id) || leaving.some((l) => l.id === id)) continue;
      leaving.unshift({
        id,
        proposal: finishedById.get(id) ?? vanished(was, now),
        since: now,
      });
      known.add(id);
    }
    for (const p of feed.finished) {
      if (
        known.has(p.id) ||
        prev.pending.has(p.id) ||
        leaving.some((l) => l.id === p.id)
      )
        continue;
      known.add(p.id);
      // finished and never waiting here: the PAPER auto-confirm, or a decision made in another window
      if (p.status === "executed" || p.status === "failed")
        leaving.unshift({ id: p.id, proposal: p, since: now });
    }
  } else {
    for (const p of feed.finished) known.add(p.id);
  }
  return {
    pending: pendingNow,
    known,
    started: true,
    leaving: leaving.slice(0, 12),
  };
}

/** The outcome lines that are still to be shown at `now` (a bad outcome stays a little longer). */
export function liveLeaving(track: Track, now: number): Leaving[] {
  return track.leaving.filter(
    (l) =>
      now - l.since < (isBad(l.proposal.status) ? RESULT_MS_BAD : RESULT_MS),
  );
}

export const isBad = (status: ProposalStatus): boolean =>
  status === "failed" || status === "expired" || status === "cancelled";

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

export function deckOf(
  pending: readonly Proposal[],
  leaving: readonly Leaving[],
): Deck {
  const ordered = orderPending(pending);
  const shown = ordered.slice(1, 1 + DECK_LINES);
  return {
    full: ordered[0] ?? null,
    lines: shown,
    more: Math.max(0, ordered.length - 1 - shown.length),
    results: leaving.slice(0, RESULT_LINES),
    resultsMore: Math.max(0, leaving.length - RESULT_LINES),
  };
}

// ---- what became of it

export type Tone = "ok" | "warn" | "info" | "error";

/** The line of an outcome: what the desk did with the proposal, in the words of the Execution Log where it has them. */
export function resultOf(p: Proposal): { text: string; tone: Tone } {
  const reason = cleanText(p.status_reason, 160);
  switch (p.status) {
    case "executed": {
      const label = cleanText(p.execution?.task_label, 40);
      const what =
        p.method === "smart_maker"
          ? `Smart Maker started${takesAfter(p) === null ? "" : `, ${p.urgency}`}`
          : p.method === "chase_exit"
            ? "Chase Exit started"
            : "Limit order placed";
      const by =
        p.decided_by === "auto_paper" ? " (auto-confirmed in Paper)" : "";
      return { text: `${what}${label ? ` · ${label}` : ""}${by}`, tone: "ok" };
    }
    case "failed":
      return {
        text: `Not started: ${reason || "the desk refused it"}`,
        tone: "error",
      };
    case "rejected":
      return { text: "Rejected", tone: "info" };
    case "expired":
      return {
        text: `Expired: ${reason || "not decided in time"}`,
        tone: "warn",
      };
    case "cancelled":
      return {
        text: `Cancelled: ${reason.replace(/^cancelled\s*/i, "") || "by the desk"}`,
        tone: "warn",
      };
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
export function decisionTime(
  p: Pick<Proposal, "time_to_decision_ms" | "created_ms" | "decided_ms">,
): string {
  const ms = finite(p.time_to_decision_ms)
    ? p.time_to_decision_ms
    : finite(p.decided_ms)
      ? p.decided_ms - p.created_ms
      : null;
  if (ms === null || ms < 0) return "";
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : fmtSpan(ms);
}

/** The status as a word of the table. */
export const STATUS_WORD: Record<ProposalStatus, string> = {
  pending: "waiting",
  executed: "started",
  failed: "refused",
  rejected: "rejected",
  expired: "expired",
  cancelled: "cancelled",
};

// ---- the history table

export interface HistoryFilter {
  source: string;
  status: string;
}

export const NO_FILTER: HistoryFilter = { source: "all", status: "all" };

/** The sources the history can be filtered by: what is in it, by the name the agent gave. */
export function sourceChoices(
  rows: readonly Proposal[],
): { value: string; label: string }[] {
  const names = [...new Set(rows.map((p) => sourceName(p)))].sort();
  return [
    { value: "all", label: "All sources" },
    ...names.map((name) => ({ value: name, label: name })),
  ];
}

export const STATUS_CHOICES: { value: string; label: string }[] = [
  { value: "all", label: "All outcomes" },
  { value: "executed", label: "Started" },
  { value: "failed", label: "Refused" },
  { value: "rejected", label: "Rejected" },
  { value: "expired", label: "Expired" },
  { value: "cancelled", label: "Cancelled" },
];

export function filterHistory(
  rows: readonly Proposal[],
  filter: HistoryFilter,
): Proposal[] {
  return rows.filter(
    (p) =>
      (filter.source === "all" || sourceName(p) === filter.source) &&
      (filter.status === "all" || p.status === filter.status),
  );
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

/** The limits that may be left empty: no limit (owner 19.12). A person still confirms each proposal unless they turned that off. */
export const OPTIONAL_LIMITS: readonly LimitKey[] = [
  "max_usd_per_proposal",
  "max_usd_per_hour",
  "max_pending",
];

/** What each limit does, its bounds and its default, as the tooltip of its field says it (the bounds are RANGES, the core's own). */
export function limitHelp(key: LimitKey): string {
  const { min, max, unit } = RANGES[key];
  const num = (value: number) => value.toLocaleString("en-US");
  const money = (value: number) => "$" + num(value);
  switch (key) {
    case "max_usd_per_proposal":
      return `Most per proposal: the largest size one proposal may have. A larger one is refused when the agent proposes it and never reaches you. A close of a position (Chase Exit) is not held to it. From ${money(min)} to ${money(max)}, $100 by default; not above the limit per hour. Empty: no limit.`;
    case "max_usd_per_hour":
      return `Most per hour: what proposals may add up to in a rolling hour (rejected ones and closes do not count). One that would pass it is refused. From ${money(min)} to ${money(max)}, $500 by default; not below the limit per proposal. Empty: no limit.`;
    case "max_pending":
      return `Most waiting: how many proposals may wait for your decision at once. One more is refused. A whole number from ${num(min)} to ${num(max)}, 10 by default. Empty: no limit.`;
    case "double_confirm_usd":
      return `Two presses above: a proposal larger than this needs a second confirm, within 3 seconds of the first. From ${money(min)} to ${money(max)}; half the limit per proposal by default.`;
    case "ttl_default_s":
      return `Waits for you: how long a proposal waits for your decision when the agent names no time, then it expires and nothing is sent. A whole number of ${unit === "s" ? "seconds" : unit} from ${num(min)} to ${num(max)}, 45 by default. An agent's own time wins.`;
  }
}

/** What is wrong with a typed value of a limit (the core's ranges), or null. */
export function limitProblem(
  key: LimitKey,
  text: string,
  settings?: Pick<
    ProposalSettings,
    "max_usd_per_proposal" | "max_usd_per_hour"
  >,
): string | null {
  const range = RANGES[key];
  const value = Number(text.trim());
  // empty (or 0) is no limit where a limit is optional
  if (OPTIONAL_LIMITS.includes(key) && (text.trim() === "" || value === 0))
    return null;
  if (text.trim() === "" || !Number.isFinite(value)) return "Enter a number.";
  if (
    (key === "max_pending" || key === "ttl_default_s") &&
    !Number.isInteger(value)
  )
    return "Enter a whole number.";
  if (value < range.min || value > range.max)
    return `From ${range.min.toLocaleString("en-US")} to ${range.max.toLocaleString("en-US")}.`;
  if (
    key === "max_usd_per_hour" &&
    settings &&
    settings.max_usd_per_proposal > 0 &&
    value < settings.max_usd_per_proposal
  )
    return "Not below the limit per proposal.";
  if (
    key === "max_usd_per_proposal" &&
    settings &&
    settings.max_usd_per_hour > 0 &&
    value > settings.max_usd_per_hour
  )
    return "Not above the limit per hour.";
  return null;
}

/** The Auto-confirm in PAPER switch: whether it is on, whether it can be used, and the words next to it. */
export function autoConfirmState(
  feed: Pick<ProposalsFeed, "mode" | "settings" | "auto_confirm_active"> | null,
  helloMode: string | null | undefined,
): { on: boolean; active: boolean; locked: boolean; note: string } {
  const mode = feed?.mode ?? (helloMode === "live" ? "live" : "paper");
  const on = feed?.settings?.auto_confirm_paper === true;
  const locked = mode === "live";
  const active = feed?.auto_confirm_active ?? (on && !locked);
  if (locked)
    return {
      on,
      active: false,
      locked,
      note: on
        ? "Never in Live: this desk is Live, so every proposal waits for you. The switch applies again in Paper."
        : "Never in Live: every proposal waits for you.",
    };
  return {
    on,
    active,
    locked,
    note: on
      ? "On: in Paper an agent's proposal is confirmed at once, with no one pressing anything. Simulated fills only."
      : "Off: every proposal waits for you.",
  };
}

/** What goes out with no one pressing anything while Auto-confirm is active: the limits that hold it, in dollars (null: none). */
export interface AutoSends {
  each: number | null;
  hour: number | null;
}

/** Null: every proposal waits for the person. The rule is the core's (core_proposals.rs, `proposals_propose`): Paper only, every proposal that passed the limits is confirmed at once, a large one too. */
export function autoSends(
  feed: Pick<ProposalsFeed, "mode" | "settings" | "auto_confirm_active"> | null,
  helloMode: string | null | undefined,
): AutoSends | null {
  if (!autoConfirmState(feed, helloMode).active) return null;
  const s = feed?.settings;
  return {
    each: s && s.max_usd_per_proposal > 0 ? s.max_usd_per_proposal : null,
    hour: s && s.max_usd_per_hour > 0 ? s.max_usd_per_hour : null,
  };
}

/** "Auto-confirm is on: a paper order up to $100 goes out by itself, at most $500 an hour. Closing a position has no limit." */
export function autoWords(auto: AutoSends): string {
  const size = auto.each === null ? "of any size" : `up to ${fmtSizeUsd(auto.each)}`;
  const hour = auto.hour === null ? "with no limit an hour" : `at most ${fmtSizeUsd(auto.hour)} an hour`;
  return `Auto-confirm is on: a paper order ${size} goes out by itself, ${hour}. An order that closes a position has no limit.`;
}

/**
 * Whether the header wears the AUTO-CONFIRM chip: the core says it is active, and the desk is not LIVE. The core holds the rule (it reads its own
 * mode when it confirms); the page does not show a chip that a LIVE desk could never have.
 */
export function autoConfirmChipOn(
  feed: Pick<ProposalsFeed, "mode" | "auto_confirm_active"> | null | undefined,
  helloMode: string | null | undefined,
): boolean {
  return (
    feed?.auto_confirm_active === true && modeOf(feed, helloMode) !== "live"
  );
}

/** Why proposals are off for the agent, from the MCP settings: null when an agent may propose. */
export function proposalsOffReason(
  mcp: { enabled: boolean; read_only: boolean } | null | undefined,
): string | null {
  if (!mcp) return null;
  if (!mcp.enabled)
    return "The MCP server is off, so no agent can reach the desk.";
  if (mcp.read_only)
    return "Read-only is on: an agent can read the desk but cannot propose. Switch Read-only off above to let it propose.";
  return null;
}

/** The mode of the desk for these words: the core's, else the hello's. */
export function modeOf(
  feed: Pick<ProposalsFeed, "mode"> | null | undefined,
  helloMode: string | null | undefined,
): "paper" | "live" | null {
  if (feed?.mode === "live" || feed?.mode === "paper") return feed.mode;
  return helloMode === "live" ? "live" : helloMode === "paper" ? "paper" : null;
}

// ---- refusals of the confirm

/** The code in front of a refusal's words (`expired: ...`), or the code the route sent. */
export function refusalCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  const text =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const match =
    /(?:^|\n)(?:[A-Za-z ]+: )?(not_found|expired|not_pending|double_confirm_required|refused|bots_paused|flattening|view_only|shutting_down)\b/.exec(
      text,
    );
  return match ? match[1] : "";
}

/**
 * What a refused proposal says to the person who asked for it from the page ("Send a test proposal"), or null when the error is not
 * the desk's refusal of a proposal. The desk's words are written for the agent and begin with its code (`bots_paused: PAUSE BOTS is
 * on, so ...`, `agent_limits: limit max_position: ...`): a code is for a program, so a person reads the words alone, and a state the
 * screen has a button for is said with the button's name.
 */
export function proposalRefusalSaid(error: unknown): string | null {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /^(?:Error: )?([a-z]+(?:_[a-z]+)+|refused|expired|flattening):\s*([\s\S]*)$/.exec(text.trim());
  if (!match) return null;
  const code = match[1];
  if (code === "bots_paused") return "Bots are paused. Press BOTS PAUSED at the top, then Resume bots, to let proposals in.";
  // the limit's own name stands in front of its words too (`limit max_position: ...`)
  const words = cleanText(match[2].replace(/^limit [a-z_]+:\s*/, ""), 300);
  if (!words) return `${code.replace(/_/g, " ")}.`;
  return words[0].toUpperCase() + words.slice(1);
}

/** What a refused confirm or reject says, in the page's words. The guard's own words follow `refused`. */
export function refusalWords(
  code: string,
  text: string,
): { text: string; tone: Tone } {
  const words = cleanText(text.replace(/^[a-z_]+:\s*/, ""), 200);
  switch (code) {
    case "expired":
      return {
        text: "It expired before it was confirmed. Nothing was sent.",
        tone: "warn",
      };
    case "not_pending":
      return {
        text: "It was already decided. Nothing was sent.",
        tone: "info",
      };
    case "not_found":
      return { text: "The desk no longer has this proposal.", tone: "info" };
    case "bots_paused":
      return {
        text: "PAUSE BOTS is on: the queue was cleared and nothing was sent. Resume the bots, then ask for the proposal again.",
        tone: "warn",
      };
    case "flattening":
      return {
        text: "The desk is flattening: nothing is confirmed until FLATTEN ALL is over, a few seconds. The proposal still waits: confirm it again then.",
        tone: "warn",
      };
    case "view_only":
      return {
        text: "Another window holds the control. Take control there, then confirm.",
        tone: "warn",
      };
    case "shutting_down":
      return { text: "The desk is stopping. Nothing was sent.", tone: "warn" };
    case "double_confirm_required":
      return {
        text: "This size needs two confirmations: press Confirm again.",
        tone: "info",
      };
    case "refused":
      return {
        text: `Not started: ${words || "the desk refused it"}`,
        tone: "error",
      };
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
  const pane =
    plot !== null && plot > 0 && plot < width
      ? plot
      : Math.max(0, width - PRICE_AXIS_WIDTH);
  return {
    left: Math.floor(chart.left + pane - pane * LIVE_EDGE_SHARE) + KEEP_GAP,
    top: chart.top,
    right: chart.right,
    bottom: chart.bottom,
  };
}

const hits = (a: Rect, b: Rect, gap: number) =>
  a.left < b.right + gap &&
  a.right > b.left - gap &&
  a.top < b.bottom + gap &&
  a.bottom > b.top - gap;

const overlapArea = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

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
export function placeStack(input: {
  size: { w: number; h: number };
  viewport: { w: number; h: number };
  top: number;
  keepouts: readonly Rect[];
  controls: readonly Rect[];
  needed?: readonly Rect[];
  keep?: { left: number; top: number } | null;
  /** where the search begins: under the header at the centre, or (the desk of 1.3.0) at the bottom right corner, over `floor` */
  from?: "top" | "end";
  /** the lowest the stack may reach; the window's bottom by default */
  floor?: number;
}): {
  left: number;
  top: number;
  clean: boolean;
  covers?: "passive" | "needed";
} | null {
  const { size, viewport, keepouts, controls } = input;
  const needed = input.needed ?? [];
  const box = (left: number, top: number): Rect => ({
    left,
    top,
    right: left + size.w,
    bottom: top + size.h,
  });
  const end = input.from === "end";
  const floor = Math.min(input.floor ?? viewport.h - 4, viewport.h - 4);
  const inside = (r: Rect) =>
    r.left >= 4 && r.right <= viewport.w - 4 && r.bottom <= floor;
  const clearOf = (r: Rect, boxes: readonly Rect[], gap: number) =>
    !boxes.some((other) => hits(r, other, gap));
  if (input.keep) {
    const r = box(input.keep.left, input.keep.top);
    if (inside(r) && clearOf(r, keepouts, KEEP_GAP) && clearOf(r, controls, 2))
      return { ...input.keep, clean: true };
  }
  // the place it holds is kept too while it covers nothing a person needs (the stack that stood on passive content does not jump about under the pointer)
  const holds = input.keep ? box(input.keep.left, input.keep.top) : null;
  const heldPassive =
    input.keep &&
    holds &&
    inside(holds) &&
    clearOf(holds, keepouts, KEEP_GAP) &&
    clearOf(holds, needed, 2);
  const centre = Math.round((viewport.w - size.w) / 2);
  // the places to try across a row: the centre and steps from it, the window's edges, and the sides of every zone (a stack fits in the gap beside one)
  const found = new Set<number>([centre, 4, viewport.w - size.w - 4]);
  for (let step = 16; step < viewport.w; step += 16)
    found.add(centre - step).add(centre + step);
  for (const zone of keepouts)
    found.add(zone.left - KEEP_GAP - size.w).add(zone.right + KEEP_GAP);
  const lefts = [...found].sort(
    (a, b) => Math.abs(a - centre) - Math.abs(b - centre),
  );
  // every place to try, the wanted one first: row by row from the top, or by the distance to the bottom right corner
  const places: { left: number; top: number }[] = [];
  if (end) {
    const corner = viewport.w - size.w - 8;
    const away = (at: { left: number; top: number }) =>
      Math.abs(corner - at.left) + (floor - size.h - at.top);
    const across = [corner, ...lefts.filter((left) => left <= corner)];
    for (
      let top = floor - size.h;
      top >= Math.max(0, input.top);
      top -= 8
    )
      for (const left of across) places.push({ left, top });
    places.sort((a, b) => away(a) - away(b));
  } else {
    for (
      let top = Math.max(0, input.top);
      top + size.h <= floor;
      top += 8
    )
      for (const left of lefts) places.push({ left, top });
  }
  let fallback: { left: number; top: number } | null = null;
  let least: { left: number; top: number; area: number } | null = null;
  for (const { left, top } of places) {
    const r = box(left, top);
    if (!inside(r) || !clearOf(r, keepouts, KEEP_GAP)) continue;
    if (clearOf(r, controls, 2)) return { left, top, clean: true };
    if (clearOf(r, needed, 2)) {
      const area = controls.reduce((sum, c) => sum + overlapArea(r, c), 0);
      if (!least || area < least.area) least = { left, top, area };
    } else fallback ??= { left, top };
  }
  if (heldPassive && input.keep)
    return { ...input.keep, clean: false, covers: "passive" };
  if (least)
    return {
      left: least.left,
      top: least.top,
      clean: false,
      covers: "passive",
    };
  return fallback ? { ...fallback, clean: false, covers: "needed" } : null;
}
