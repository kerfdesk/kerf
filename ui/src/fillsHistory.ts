// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// My Fills from the exchange's history: the session's fills (the execution log, which a restart forgets) are merged with what
// `GET /api/fills/history?coin=` says Hyperliquid has of this account on the market (its last 30 days), so the entries, exits and
// markouts stay on the candles after a restart. The route is asked once when a market opens and again after a minute while it
// stays open, never in a tight loop; a core that has no such route, or refuses, leaves the overlay as it was (the session's
// fills). The merge has no duplicates: a fill is the same by its id, else by its time, price, size and side. No DOM and no
// React in here, so it is tested on its own (tests/fills-history.test.mjs).

import type { OwnFill } from "./chartMarkers.ts";

/** A fill of the history, as `GET /api/fills/history` lists it. */
export interface FillRow {
  id: string;
  t_ms: number;
  px: number;
  sz: number;
  side: "buy" | "sell";
  dir: string;
  fee_usd: number;
  closed_pnl: number;
  oid: number | null;
  maker: boolean;
  session: boolean;
}

/** The answer of the route. */
export interface FillsHistory {
  coin: string;
  /** `exchange`: Hyperliquid's own list; `session`: only this session's fills (PAPER, or the exchange could not be asked) */
  source: "exchange" | "session";
  account: string | null;
  from_ms: number;
  fills: FillRow[];
  truncated: boolean;
  note: string | null;
}

/** How long an answer is kept before the open market asks again, ms. */
export const HISTORY_TTL_MS = 60_000;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function rowOf(raw: unknown): FillRow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  if (!finite(row.t_ms) || !(finite(row.px) && row.px > 0) || !(finite(row.sz) && row.sz > 0)) return null;
  if (row.side !== "buy" && row.side !== "sell") return null;
  if (typeof row.id !== "string" && !finite(row.id)) return null;
  return {
    id: String(row.id),
    t_ms: row.t_ms,
    px: row.px,
    sz: row.sz,
    side: row.side,
    dir: typeof row.dir === "string" ? row.dir : "",
    fee_usd: finite(row.fee_usd) ? row.fee_usd : 0,
    closed_pnl: finite(row.closed_pnl) ? row.closed_pnl : 0,
    oid: finite(row.oid) ? row.oid : null,
    maker: row.maker === true,
    session: row.session === true,
  };
}

/** The answer as the core gives it, read leniently: a row that does not read is left out, an answer that is not one is null. */
export function parseHistory(raw: unknown): FillsHistory | null {
  if (typeof raw !== "object" || raw === null) return null;
  const answer = raw as Record<string, unknown>;
  if (!Array.isArray(answer.fills)) return null;
  const fills: FillRow[] = [];
  for (const item of answer.fills) {
    const row = rowOf(item);
    if (row) fills.push(row);
  }
  fills.sort((a, b) => a.t_ms - b.t_ms);
  return {
    coin: typeof answer.coin === "string" ? answer.coin : "",
    source: answer.source === "exchange" ? "exchange" : "session",
    account: typeof answer.account === "string" ? answer.account : null,
    from_ms: finite(answer.from_ms) ? answer.from_ms : 0,
    fills,
    truncated: answer.truncated === true,
    note: typeof answer.note === "string" && answer.note !== "" ? answer.note : null,
  };
}

/** A fill of the history as the chart's overlay draws it: no markout (the history has none), the closed P&L in its place. */
export function ownFillOf(row: FillRow): OwnFill {
  return {
    id: `f${row.id}`,
    t: row.t_ms,
    px: row.px,
    sz: row.sz,
    usd: row.sz * row.px,
    buy: row.side === "buy",
    m5: null,
    m30: null,
    liquidity: row.maker ? "maker" : "taker",
    past: { dir: row.dir, pnl: row.closed_pnl, fee: row.fee_usd },
  };
}

/** How far apart (ms) two lists may time one fill and still be the same fill: the log stamps a fill when the page heard it. */
const SAME_FILL_MS = 2_000;

/**
 * The session's fills and the history's, oldest first, each fill once. The same id is the same fill; so is the same side,
 * price and size within a couple of seconds. Of two that are the same the session's stays: it has the markouts.
 */
export function mergeFills(session: readonly OwnFill[], history: readonly OwnFill[]): OwnFill[] {
  if (history.length === 0) return [...session];
  const ids = new Set<string>();
  const byShape = new Map<string, number[]>();
  const shape = (fill: OwnFill) => `${fill.buy ? "b" : "s"}|${fill.px}|${fill.sz}`;
  for (const fill of session) {
    ids.add(fill.id);
    const key = shape(fill);
    const times = byShape.get(key);
    if (times) times.push(fill.t);
    else byShape.set(key, [fill.t]);
  }
  const out = [...session];
  for (const fill of history) {
    if (ids.has(fill.id)) continue;
    const times = byShape.get(shape(fill));
    if (times && times.some((t) => Math.abs(t - fill.t) <= SAME_FILL_MS)) continue;
    // two history rows that are one (a replayed page): the first stays
    ids.add(fill.id);
    out.push(fill);
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** The note the overlay gives when there is no fill to draw at all, from what the history said. */
export function noFillsNote(history: Pick<FillsHistory, "source" | "note"> | null): string {
  if (history?.source === "exchange") return "fills: none of yours on this market in the exchange's last 30 days";
  return history?.note ? `fills: none of yours on this market in this session yet (${history.note})` : "fills: none of yours on this market in this session yet";
}

/**
 * Asks for a market's history and keeps the answer: once when the market opens, again after `HISTORY_TTL_MS` while it stays
 * open. An answer or a refusal both start the minute, so a core that says no is not asked in a loop. The answer of a market that
 * is no longer the one shown is let go.
 */
export class FillsHistoryKeeper {
  coin = "";
  fills: OwnFill[] = [];
  info: Pick<FillsHistory, "source" | "note" | "truncated"> | null = null;
  /** bumped with every answer: what is merged from it can be told apart from the one before */
  version = 0;
  private at = 0;
  private busy = false;
  private read: (path: string) => Promise<unknown>;
  private now: () => number;
  private onAnswer: () => void;

  constructor(read: (path: string) => Promise<unknown>, now: () => number, onAnswer: () => void) {
    this.read = read;
    this.now = now;
    this.onAnswer = onAnswer;
  }

  /** Forgets the market and what it said (another market, or the overlay went off). */
  reset() {
    this.coin = "";
    this.fills = [];
    this.info = null;
    this.at = 0;
    this.busy = false;
    this.version += 1;
  }

  /** The history of `coin` is wanted now: asks unless it is on its way or was taken less than a minute ago. */
  want(coin: string): void {
    if (this.coin !== coin) {
      this.reset();
      this.coin = coin;
    }
    if (this.busy) return;
    const now = this.now();
    if (this.at > 0 && now - this.at < HISTORY_TTL_MS) return;
    this.busy = true;
    this.at = now;
    const asked = coin;
    this.read(`/api/fills/history?coin=${encodeURIComponent(coin)}`).then(
      (answer) => this.took(asked, parseHistory(answer)),
      () => this.took(asked, null),
    );
  }

  private took(asked: string, history: FillsHistory | null) {
    // the market changed while the answer was on its way: it is for nobody now
    if (this.coin !== asked) return;
    this.busy = false;
    this.at = this.now();
    if (history) {
      this.fills = history.fills.map(ownFillOf);
      this.info = { source: history.source, note: history.note, truncated: history.truncated };
    }
    this.version += 1;
    this.onAnswer();
  }
}
