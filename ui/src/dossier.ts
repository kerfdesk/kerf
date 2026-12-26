// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The dossier of an account clicked in X-Ray: what its card says in each state of the read, the positions
// sorted by size with the liquidation scale of each (where the mark stands between the liquidation price
// and the entry, and how far it has left), the trades and what X-Ray itself saw, the polling schedule, and
// what the watch and alert buttons send. The reads are the desk's
// (crates/kerf/src/core_dossier.rs); the sandbox simulates them (src/demo/xray.ts). No DOM and no React in
// here, so it is tested on its own (tests/dossier.test.mjs).

import { fmtClock, fmtCompact, fmtFixed, fmtSignedUsd, fmtSizeUsd, symbolOf } from "./format.ts";
import type { Dossier, DossierAnswer, DossierFill, DossierPosition, DossierSeen, DossierState } from "./types";

/** A dossier that is still being read is asked for again this often, and at most this many times. */
export const POLL_MS = 1_500;
export const POLL_MAX = 40;
/** What the desk gives a dossier when it does not say: X-Ray's hard ceiling of weight a minute. */
export const DEFAULT_BUDGET_PER_MIN = 240;
/** The distance to a liquidation price under which the scale is amber, and red. */
export const LIQ_AMBER_PCT = 10;
export const LIQ_RED_PCT = 3;
/** The label of an account is at most this long (the watch list's own limit). */
export const LABEL_MAX = 32;

/** The words of a simulated account in the sandbox: nothing on its card is a real account. */
export const SIMULATED_NOTE = "simulated account";

const STATES: readonly DossierState[] = ["ready", "loading", "waiting", "failed", "none"];
const PART_STATES = ["ready", "loading", "waiting", "failed"] as const;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const numOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function readPosition(raw: unknown): DossierPosition | null {
  if (!isObject(raw) || typeof raw.coin !== "string") return null;
  const szi = num(raw.szi);
  return {
    coin: raw.coin,
    name: text(raw.name, raw.coin) || raw.coin,
    dex: text(raw.dex),
    side: raw.side === "short" || (raw.side !== "long" && szi < 0) ? "short" : "long",
    szi,
    entry_px: num(raw.entry_px),
    mark_px: numOrNull(raw.mark_px),
    value_usd: Math.abs(num(raw.value_usd)),
    unrealized_pnl: num(raw.unrealized_pnl),
    leverage: num(raw.leverage, 1),
    cross: raw.cross !== false,
    liquidation_px: numOrNull(raw.liquidation_px),
    liq_distance_pct: numOrNull(raw.liq_distance_pct),
  };
}

function readFill(raw: unknown): DossierFill | null {
  if (!isObject(raw) || typeof raw.coin !== "string") return null;
  return {
    t_ms: num(raw.t_ms),
    coin: raw.coin,
    name: text(raw.name, raw.coin) || raw.coin,
    side: raw.side === "sell" ? "sell" : "buy",
    dir: text(raw.dir),
    px: num(raw.px),
    sz: num(raw.sz),
    usd: num(raw.usd),
    closed_pnl: numOrNull(raw.closed_pnl),
    fee: numOrNull(raw.fee),
    taker: typeof raw.taker === "boolean" ? raw.taker : null,
  };
}

function readSeen(raw: unknown): DossierSeen | null {
  if (!isObject(raw) || typeof raw.coin !== "string") return null;
  return {
    t_ms: num(raw.t_ms),
    coin: raw.coin,
    name: text(raw.name, raw.coin) || raw.coin,
    side: raw.side === "sell" ? "sell" : "buy",
    as: raw.as === "maker" ? "maker" : "taker",
    px: num(raw.px),
    usd: num(raw.usd),
    intent_label: typeof raw.intent_label === "string" ? raw.intent_label : null,
    confirmed: raw.confirmed === true,
  };
}

function readDossier(raw: unknown): Dossier | null {
  if (!isObject(raw) || typeof raw.address !== "string") return null;
  const fills = isObject(raw.fills) ? raw.fills : {};
  const totals = isObject(raw.totals) ? raw.totals : {};
  const nearest = isObject(raw.nearest_liq) && typeof raw.nearest_liq.coin === "string" ? raw.nearest_liq : null;
  const positions = list(raw.positions).map(readPosition).filter((p): p is DossierPosition => p !== null);
  return {
    address: raw.address,
    short: text(raw.short, raw.address),
    label: typeof raw.label === "string" && raw.label !== "" ? raw.label : null,
    kind: raw.kind === "vault" || raw.kind === "vault_member" ? raw.kind : "wallet",
    vault: typeof raw.vault === "string" ? raw.vault : null,
    watched: raw.watched === true,
    alert_next: raw.alert_next === true,
    fetched_ms: num(raw.fetched_ms),
    age_ms: Math.max(0, num(raw.age_ms)),
    account_value: num(raw.account_value),
    positions,
    totals: {
      long_usd: num(totals.long_usd),
      short_usd: num(totals.short_usd),
      net_usd: num(totals.net_usd),
      unrealized_pnl: num(totals.unrealized_pnl),
      positions: num(totals.positions, positions.length),
    },
    nearest_liq: nearest ? { coin: text(nearest.coin), name: text(nearest.name, text(nearest.coin)), distance_pct: num(nearest.distance_pct) } : null,
    dexs: list(raw.dexs).filter((d): d is string => typeof d === "string"),
    fills: {
      state: PART_STATES.find((s) => s === fills.state) ?? "loading",
      error: typeof fills.error === "string" ? fills.error : null,
      rows: list(fills.rows).map(readFill).filter((f): f is DossierFill => f !== null),
      more: fills.more === true,
      window_h: num(fills.window_h, 24),
    },
    seen: list(raw.seen).map(readSeen).filter((s): s is DossierSeen => s !== null),
    errors: list(raw.errors).filter((e): e is string => typeof e === "string"),
    weight: num(raw.weight),
  };
}

/** The answer of the desk (the route's, or the push's) as a view; null when it is not one. Anything missing is read as empty, nothing throws. */
export function readAnswer(raw: unknown): DossierAnswer | null {
  if (!isObject(raw) || typeof raw.address !== "string") return null;
  const state = STATES.find((s) => s === raw.state);
  if (!state) return null;
  const budget = isObject(raw.budget) ? raw.budget : {};
  return {
    address: raw.address,
    state,
    retry_ms: numOrNull(raw.retry_ms),
    errors: list(raw.errors).filter((e): e is string => typeof e === "string"),
    budget: { per_min: num(budget.per_min, DEFAULT_BUDGET_PER_MIN), ttl_ms: num(budget.ttl_ms, 60_000) },
    dossier: readDossier(raw.dossier),
  };
}

// the polling schedule

/** Whether the answer is still being read: the positions, or the trades after them. */
export function isBusy(answer: DossierAnswer | null): boolean {
  if (!answer) return false;
  if (answer.state === "loading" || answer.state === "waiting") return true;
  const fills = answer.dossier?.fills.state;
  return fills === "loading" || fills === "waiting";
}

/** After how long to ask again: while a part is being read, every 1.5 s, at most 40 times; null when to stop. */
export function nextPoll(answer: DossierAnswer | null, polls: number): number | null {
  return isBusy(answer) && polls < POLL_MAX ? POLL_MS : null;
}

/** The asks ran out while the read was still going on. */
export function pollGaveUp(answer: DossierAnswer | null, polls: number): boolean {
  return isBusy(answer) && polls >= POLL_MAX;
}

/** Seconds to wait for room in the budget, at least 1: "about 4 s". */
export function waitSeconds(retryMs: number | null | undefined): number | null {
  return retryMs == null || !Number.isFinite(retryMs) ? null : Math.max(1, Math.ceil(retryMs / 1000));
}

// the words of each state

export interface StatusLine {
  tone: "busy" | "error" | "idle";
  text: string;
}

/**
 * What the card says in place of the positions (or over the old ones while a refresh runs): null when the dossier is read and
 * nothing is to be said.
 */
export function statusLine(answer: DossierAnswer | null, polls: number): StatusLine | null {
  if (!answer) return { tone: "busy", text: "Asking the desk…" };
  const seconds = waitSeconds(answer.retry_ms);
  if (pollGaveUp(answer, polls)) return { tone: "idle", text: `Still not read after ${POLL_MAX} tries: press Refresh to ask again.` };
  switch (answer.state) {
    case "none":
      return { tone: "idle", text: "The desk keeps no dossier of this account: press Refresh to read it." };
    case "waiting":
      return { tone: "busy", text: seconds === null ? "Waiting for room in X-Ray's request budget." : `Waiting for room in X-Ray's request budget, about ${seconds} s.` };
    case "loading":
      return { tone: "busy", text: "Reading the positions from Hyperliquid…" };
    case "failed":
      return { tone: "error", text: `The positions could not be read: ${answer.errors.join("; ") || "no answer from Hyperliquid"}` };
    default:
      return null;
  }
}

/** "read 12 s ago", "read 3 min ago", "read 2 h ago". */
export function ageText(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 90) return `read ${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `read ${minutes} min ago` : `read ${Math.round(minutes / 60)} h ago`;
}

/** The age of a read in the fewest characters, for the Refresh button: "12 s", "3 min", "2 h". */
export function shortAge(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 90) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

export const KIND_TEXT = { wallet: "Wallet", vault: "Vault", vault_member: "Vault member" } as const;

/** What the account is called: its label, else its short address. */
export function headerName(dossier: Pick<Dossier, "label" | "short">): string {
  return dossier.label || dossier.short;
}

// the positions

/**
 * A price with its digits: six significant figures, the way an exchange gives a liquidation price (the market's tick grid
 * is not at hand for a market of another dex).
 */
export function exactPx(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const magnitude = Math.floor(Math.log10(Math.abs(value)));
  return fmtFixed(value, Math.max(0, Math.min(8, 5 - magnitude)));
}

/** The positions by size, the largest first (a tie by market name). */
export function sortPositions(positions: readonly DossierPosition[]): DossierPosition[] {
  return [...positions].sort((a, b) => b.value_usd - a.value_usd || a.name.localeCompare(b.name));
}

export type LiqTone = "none" | "red" | "amber" | "ok";

/**
 * Where a position stands against its liquidation price, as a track: the liquidation price is its start (0),
 * the entry and the mark are on it by how much price they have left, and the end (1) is whichever of the two is
 * further. A long and a short read the same way: the nearer the mark is to the start, the nearer the liquidation.
 */
export interface LiqScale {
  /** `none`: the exchange gives no liquidation price, there is no track to draw */
  tone: LiqTone;
  /** 0 to 1 from the liquidation price; null when that price is not known */
  entryAt: number | null;
  markAt: number | null;
  /** the mark is at the liquidation price or past it */
  breached: boolean;
  /** how far the mark is from the liquidation price, in percent of the mark and in price: never negative, null when not known */
  awayPct: number | null;
  awayPx: number | null;
}

const NO_SCALE: LiqScale = { tone: "none", entryAt: null, markAt: null, breached: false, awayPct: null, awayPx: null };
const usable = (px: number | null | undefined): px is number => typeof px === "number" && Number.isFinite(px) && px > 0;

/** The track of a position: amber when the mark is under 10 % from the liquidation price, red under 3 %. */
export function liqScale(position: Pick<DossierPosition, "side" | "entry_px" | "mark_px" | "liquidation_px" | "liq_distance_pct">): LiqScale {
  const liq = position.liquidation_px;
  if (!usable(liq)) return NO_SCALE;
  // what is left of the price before the liquidation: positive on the side where the position lives
  const way = position.side === "long" ? 1 : -1;
  const entry = usable(position.entry_px) ? way * (position.entry_px - liq) : null;
  const mark = usable(position.mark_px) ? way * (position.mark_px - liq) : null;
  const span = Math.max(entry ?? 0, mark ?? 0);
  const at = (left: number | null) => (left === null ? null : span > 0 ? Math.min(1, Math.max(0, left / span)) : 0);
  const breached = mark !== null && mark <= 0;
  const given = position.liq_distance_pct;
  const awayPct = breached ? 0 : given !== null && Number.isFinite(given) ? Math.abs(given) : mark !== null ? (mark / (position.mark_px as number)) * 100 : null;
  const tone: LiqTone = awayPct === null ? "ok" : awayPct < LIQ_RED_PCT ? "red" : awayPct < LIQ_AMBER_PCT ? "amber" : "ok";
  return { tone, entryAt: at(entry), markAt: at(mark), breached, awayPct, awayPx: mark === null ? null : Math.max(0, mark) };
}

/** A distance in price with the digits that matter: four significant figures ("8,410", "3.512", "0.04512"). */
export function gapPx(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const magnitude = Math.floor(Math.log10(Math.abs(value)));
  return fmtFixed(value, Math.max(0, Math.min(8, 3 - magnitude)));
}

export interface LiqView extends LiqScale {
  px: string;
  /** the signed distance as the desk gives it, "-12.4%" ("" when there is none) */
  distance: string;
  /** what the row says of the distance: "12.4% to liq", and the same in price, "8,410" */
  away: string;
  gap: string;
  /** what a position without a liquidation price says in place of the track */
  none: string;
  title: string;
}

/**
 * What a position without a liquidation price says: the exchange gives none for a cross position its account covers
 * many times over, and a vault's line is the net of its members' books.
 */
export function noLiqText(cross: boolean, vault: boolean): string {
  return vault ? "no liq (the vault's net book)" : cross ? "no liq (cross, well covered)" : "no liq price given";
}

/** The liquidation price of a position, how far it is in percent and in price, and its track. */
export function liqView(position: Pick<DossierPosition, "side" | "entry_px" | "mark_px" | "liquidation_px" | "liq_distance_pct" | "cross">, vault = false): LiqView {
  const scale = liqScale(position);
  if (scale.tone === "none") {
    const none = noLiqText(position.cross, vault);
    return { ...scale, px: "none", distance: "", away: "", gap: "", none, title: vault ? "a vault has no liquidation price of its own: this line is the net of its members' positions" : "the exchange gives no liquidation price for this position: its margin covers it at any price worth naming" };
  }
  const px = exactPx(position.liquidation_px);
  const signed = position.liq_distance_pct;
  if (scale.awayPct === null) return { ...scale, px, distance: "—", away: "", gap: "", none: "", title: `liquidation price ${px}: the mark is not known, so the distance is not either` };
  const pct = scale.awayPct.toFixed(1);
  // the desk's sign: the liquidation price of a long is below the mark
  const below = signed !== null ? signed < 0 : position.side === "long";
  const gap = scale.awayPx === null || scale.breached ? "" : gapPx(scale.awayPx);
  return {
    ...scale,
    px,
    distance: `${below ? "-" : "+"}${pct}%`,
    away: scale.breached ? (position.mark_px === position.liquidation_px ? "at liq" : "past liq") : `${pct}% to liq`,
    gap,
    none: "",
    title: `liquidated at ${px}: ${pct}% ${below ? "below" : "above"} the mark${gap ? ` (${gap} in price)` : ""}${scale.tone === "red" ? " - very close" : scale.tone === "amber" ? " - close" : ""}`,
  };
}

export interface PositionView {
  key: string;
  coin: string;
  name: string;
  dex: string;
  long: boolean;
  /** "LONG" or "SHORT" */
  side: string;
  size: string;
  sizeUsd: string;
  entry: string;
  mark: string;
  upnl: number;
  upnlText: string;
  liq: LiqView;
  /** "10x cross" */
  leverage: string;
  /** the market the desk has selected */
  selected: boolean;
  title: string;
}

/** The positions of the card in order, with their texts. `vault`: the account is a vault, whose lines are the net of its members' books. */
export function positionViews(positions: readonly DossierPosition[], selectedCoin: string | null, vault = false): PositionView[] {
  return sortPositions(positions).map((p) => {
    const size = Math.abs(p.szi);
    return {
      key: `${p.dex}:${p.coin}`,
      coin: p.coin,
      name: p.name,
      dex: p.dex,
      long: p.side === "long",
      side: p.side === "long" ? "Long" : "Short",
      size: fmtFixed(size, size >= 100 ? 2 : size >= 1 ? 3 : 4),
      sizeUsd: fmtSizeUsd(p.value_usd),
      entry: exactPx(p.entry_px),
      mark: exactPx(p.mark_px),
      upnl: p.unrealized_pnl,
      upnlText: fmtSignedUsd(p.unrealized_pnl, Math.abs(p.unrealized_pnl) >= 1000 ? 0 : 2),
      liq: liqView(p, vault),
      leverage: `${Number.isInteger(p.leverage) ? p.leverage : p.leverage.toFixed(1)}x ${p.cross ? "cross" : "isolated"}`,
      selected: selectedCoin !== null && p.coin === selectedCoin,
      title: `${p.name}${p.dex ? ` (${p.dex})` : ""}: ${p.side} ${fmtFixed(size, 4)} at ${exactPx(p.entry_px)}, mark ${exactPx(p.mark_px)}`,
    };
  });
}

export interface TotalPart {
  label: string;
  value: string;
  tone: "bid" | "ask" | "dim";
  title: string;
}

/** What the card says of an account that holds nothing: one line, not a row of zeros. */
export const NO_POSITION_LINE = "No open perp position on any dex";

/** The totals line: long, short and net exposure, and the unrealized P&L. */
export function totalParts(totals: Dossier["totals"]): TotalPart[] {
  const usd = (value: number) => `$${fmtCompact(Math.abs(value))}`;
  const signed = (value: number) => `${value < 0 ? "-" : value > 0 ? "+" : ""}${usd(value)}`;
  return [
    { label: "Long", value: usd(totals.long_usd), tone: "bid", title: "the notional of the long positions" },
    { label: "Short", value: usd(totals.short_usd), tone: "ask", title: "the notional of the short positions" },
    { label: "Net", value: signed(totals.net_usd), tone: totals.net_usd > 0 ? "bid" : totals.net_usd < 0 ? "ask" : "dim", title: "long minus short: the account's net exposure" },
    { label: "uPnL", value: signed(totals.unrealized_pnl), tone: totals.unrealized_pnl > 0 ? "bid" : totals.unrealized_pnl < 0 ? "ask" : "dim", title: "unrealized P&L of every open position" },
  ];
}

// trades and what X-Ray saw

export interface FillsLine {
  kind: "loading" | "waiting" | "failed" | "empty" | "ready";
  text: string;
}

/** What the Recent trades section says of its read ("ready" with trades says nothing), with the waiting words of the budget. */
export function fillsLine(fills: Dossier["fills"], retryMs: number | null): FillsLine {
  if (fills.state === "waiting") {
    const seconds = waitSeconds(retryMs);
    return { kind: "waiting", text: seconds === null ? "waiting for API budget" : `waiting for API budget, about ${seconds} s` };
  }
  if (fills.state === "loading") return { kind: "loading", text: `reading the trades of the last ${fills.window_h} h…` };
  if (fills.state === "failed") return { kind: "failed", text: `trades not read: ${fills.error || "no answer from Hyperliquid"}` };
  return fills.rows.length === 0 ? { kind: "empty", text: `no trades in the last ${fills.window_h} h` } : { kind: "ready", text: "" };
}

/** "more in the last 24 h" under a list that was cut. */
export function moreLine(fills: Dossier["fills"]): string | null {
  return fills.more ? `more in the last ${fills.window_h} h` : null;
}

/** A signed amount in few characters: "-$410.73", "+$3.0K". */
function compactSigned(value: number): string {
  if (Math.abs(value) < 1000) return fmtSignedUsd(value, 2);
  return `${value < 0 ? "-" : "+"}$${fmtCompact(Math.abs(value))}`;
}

export interface FillView {
  key: string;
  /** hours and minutes: the seconds are in the tooltip */
  time: string;
  name: string;
  dir: string;
  buy: boolean;
  px: string;
  usd: string;
  /** "—" for a trade that realized nothing (an opening) */
  pnl: string;
  pnlTone: "bid" | "ask" | "dim";
  title: string;
}

/** What a trade did, in the room a row has: a liquidation says "Liquidated" (the margin mode and side are in the tooltip), anything else as the exchange gives it. */
export function fillDir(dir: string, side: string): string {
  if (/^liquidated/i.test(dir)) return "Liquidated";
  return dir || (side === "buy" ? "Buy" : "Sell");
}

export function fillViews(rows: readonly DossierFill[]): FillView[] {
  return rows.map((fill, i) => {
    const pnl = fill.closed_pnl;
    const realized = pnl !== null && Math.abs(pnl) >= 0.005;
    return {
      key: `${fill.t_ms}:${fill.coin}:${i}`,
      time: fmtClock(fill.t_ms).slice(0, 5),
      name: symbolOf(fill.name),
      dir: fillDir(fill.dir, fill.side),
      buy: fill.side === "buy",
      px: exactPx(fill.px),
      usd: `$${fmtCompact(fill.usd)}`,
      pnl: realized ? compactSigned(pnl as number) : "—",
      pnlTone: !realized ? "dim" : (pnl ?? 0) > 0 ? "bid" : "ask",
      title: `${fmtClock(fill.t_ms)} ${fill.dir || fill.side} ${fmtFixed(fill.sz, 4)} ${fill.name} at ${exactPx(fill.px)}${fill.taker === null ? "" : fill.taker ? " as taker" : " as maker"}${fill.fee === null ? "" : `, fee ${fmtFixed(fill.fee, 4)}`}`,
    };
  });
}

export interface SeenView {
  key: string;
  /** hours and minutes: the seconds are in the tooltip */
  time: string;
  name: string;
  buy: boolean;
  as: string;
  usd: string;
  intent: string;
  title: string;
}

/** What X-Ray itself saw the account do, newest first. */
export function seenViews(rows: readonly DossierSeen[]): SeenView[] {
  return rows.map((row, i) => ({
    key: `${row.t_ms}:${row.coin}:${i}`,
    time: fmtClock(row.t_ms).slice(0, 5),
    name: symbolOf(row.name),
    buy: row.side === "buy",
    as: row.as,
    usd: `$${fmtCompact(row.usd)}`,
    intent: row.intent_label ? `${row.intent_label}${row.confirmed ? "" : " est."}` : "",
    title: `${fmtClock(row.t_ms)} ${row.side === "buy" ? "bought" : "sold"} as ${row.as} at ${exactPx(row.px)}${row.intent_label ? `: ${row.intent_label}${row.confirmed ? "" : " (estimated from the account's last read, confirmed by the next one)"}` : ""}`,
  }));
}

/** "cost 62 weight of the 240 a minute X-Ray may use". */
export function costLine(dossier: Pick<Dossier, "weight">, budget: DossierAnswer["budget"]): string {
  return `cost ${dossier.weight} weight of the ${budget.per_min} a minute X-Ray may use`;
}

/** The errors of single dexs the read met: one line each ("xyz: Hyperliquid answered 429"). */
export function dexErrors(answer: Pick<DossierAnswer, "errors">, dossier: Pick<Dossier, "errors"> | null): string[] {
  return [...new Set([...(dossier?.errors ?? []), ...answer.errors])];
}

// the watch and alert buttons

/** The card's editable name, cut to what the watch list keeps. */
export function cleanLabel(label: string): string {
  return label.trim().slice(0, LABEL_MAX);
}

/** The body of `POST /api/xray/watch` for the button: adds the account with its label, or takes it off. */
export function watchBody(address: string, label: string, watching: boolean): { address: string; label: string; kind: "whale" | "vault"; remove?: true } {
  return watching ? { address, label: cleanLabel(label), kind: "whale", remove: true } : { address, label: cleanLabel(label), kind: "whale" };
}

/** The body of `POST /api/xray/alert-next`. */
export function alertBody(address: string, on: boolean, label: string): { address: string; on: boolean; label: string } {
  return { address, on, label: cleanLabel(label) };
}

export const WATCH_TITLE = "Read this account every minute: its position changes show on the tape, even on markets X-Ray does not follow. The name next to it is its label on the watch list.";
export const ALERT_TITLE = "One alert, with the signal sound, on this account's next trade on the markets X-Ray follows (the selected market and the scan markets). An unwatched account joins the watch list. The flag clears itself once it has fired.";

/** What the watch button and the alert button say. */
export function buttonTexts(dossier: Pick<Dossier, "watched" | "alert_next">): { watch: string; alert: string } {
  return { watch: dossier.watched ? "Watching" : "+ Watchlist", alert: dossier.alert_next ? "Alert armed" : "Alert next trade" };
}

/** The toast of a watch button that worked. */
export function watchToast(name: string, on: boolean): string {
  return on ? `Watching ${name}` : `Stopped watching ${name}`;
}

/** The toast of an alert that was armed or cleared. */
export function alertArmedToast(name: string, on: boolean, added: boolean): string {
  return on ? `Alert armed: ${name} is announced once, on its next trade on a market X-Ray follows${added ? " (added to the watch list)" : ""}` : `Alert cleared for ${name}`;
}
