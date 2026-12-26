// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Journal page of REVIEW (v1.3 RC6): the lines of the execution log as the page lays them (engine, action, side, result, the timings),
// the filters over them, and the life of one order - decided, signed, sent, acknowledged, filled - with the times the desk has for each
// step. No page and no store in here, so it is tested on its own (tests/v130-review-journal.test.mjs).
//
// What a line of the log knows (`ExecLog`): when it was written (`t_ms`, after the exchange's answer for an order), the time the decision took
// (`decide_us`, from the market data frame to the order handed to the signer), the time the signing took (`sign_us`) and the time from the
// send to the exchange's acknowledgement (`ack_ms`). The moment of the send itself and the door's wait before it are not in a line: that step
// has no time, and the page says so. A fill is a line of its own: it carries no order number, so the order it belongs to is found by market,
// side and price (the latest earlier line that placed or moved it).

import { engineGroup, type EngineGroup } from "./logWords.ts";
import { deskClockMs } from "./deskTime.ts";
import type { ExecLog } from "./types.ts";

// the words of a line are shared with the Execution of the strip
export { engineGroup, happened, resultWords, sourceName, splitSide, taskOwners, type EngineGroup } from "./logWords.ts";

// ---- one line ----

const NAME: Partial<Record<EngineGroup, string>> = {
  "smart maker": "smart maker",
  ladders: "ladder",
  stops: "stop",
  twap: "twap",
  bots: "bot",
};

/** The engine as the table says it: `chase#3` is "smart maker #3". */
export function engineName(owner: string): string {
  const group = engineGroup(owner);
  const at = owner.indexOf("#");
  if (group === "manual") return "manual";
  if (group === "other" || at < 0) return owner;
  return `${NAME[group]} #${owner.slice(at + 1)}`;
}

export type EngineFilter =
  | "all"
  | "manual"
  | "smart maker"
  | "ladders"
  | "stops"
  | "twap"
  | "bots"
  | "refused";

export const ENGINE_FILTERS: readonly EngineFilter[] = [
  "all",
  "manual",
  "smart maker",
  "ladders",
  "stops",
  "twap",
  "bots",
  "refused",
];

export function matchesEngine(
  row: Pick<ExecLog, "owner" | "ok">,
  filter: EngineFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "refused") return !row.ok;
  return engineGroup(row.owner) === filter;
}

/** How many lines each chip would show: a chip that shows nothing is not drawn (except `all` and `refused`). */
export function engineCounts(
  rows: readonly Pick<ExecLog, "owner" | "ok">[],
): Record<EngineFilter, number> {
  const counts: Record<EngineFilter, number> = {
    all: rows.length,
    manual: 0,
    "smart maker": 0,
    ladders: 0,
    stops: 0,
    twap: 0,
    bots: 0,
    refused: 0,
  };
  for (const row of rows) {
    const group = engineGroup(row.owner);
    if (group !== "other") counts[group] += 1;
    if (!row.ok) counts.refused += 1;
  }
  return counts;
}

/** The order number of the exchange, when a line says it ("resting oid 1002", "oid 1001"). */
export function oidOf(row: Pick<ExecLog, "detail" | "result">): string | null {
  return (
    /\boid\s+(\d+)/i.exec(row.result)?.[1] ??
    /\boid\s+(\d+)/i.exec(row.detail)?.[1] ??
    null
  );
}

/** A line the search box finds: its engine, market, action, order, result or an order number, in any case. */
export function matchesSearch(
  row: ExecLog,
  marketName: string | undefined,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    row.owner,
    engineName(row.owner),
    row.coin,
    marketName ?? "",
    row.kind,
    row.detail,
    row.result,
  ].some((text) => text.toLowerCase().includes(q));
}

/** The lines of a range: those written at or after its start (`from_ms` of the journal's answer). */
export function inRange<T extends Pick<ExecLog, "t_ms">>(
  rows: readonly T[],
  fromMs: number | null,
): T[] {
  return fromMs == null || fromMs <= 0
    ? [...rows]
    : rows.filter((row) => row.t_ms >= fromMs);
}

// ---- the life of an order ----

/** The actions that put an order on the book or move it. */
const ORDER_ACTIONS: ReadonlySet<string> = new Set([
  "place",
  "modify",
  "ioc",
  "trigger",
  "batch",
  "ladder",
  "entry",
  "close",
  "stop",
  "protect",
  "move",
  "reverse",
  "bulk",
  "basket",
  "pair",
  "copy",
]);

export const isOrderAction = (row: Pick<ExecLog, "kind">): boolean =>
  ORDER_ACTIONS.has(row.kind);

interface Leg {
  side: "buy" | "sell";
  size: number;
  px: number;
}

function legOf(detail: string): Leg | null {
  const m =
    /^(BUY|SELL)\s+([0-9][0-9,]*\.?[0-9]*)\s+@\s+([0-9][0-9,]*\.?[0-9]*)/.exec(
      detail,
    );
  if (!m) return null;
  const size = Number(m[2].replace(/,/g, ""));
  const px = Number(m[3].replace(/,/g, ""));
  return Number.isFinite(size) && Number.isFinite(px)
    ? { side: m[1] === "BUY" ? "buy" : "sell", size, px }
    : null;
}

const samePx = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/** The latest line before a fill that placed or moved an order of the fill's market, side and price. */
export function orderOfFill(
  fill: ExecLog,
  rows: readonly ExecLog[],
): ExecLog | null {
  const leg = legOf(fill.detail);
  if (!leg) return null;
  let best: ExecLog | null = null;
  for (const row of rows) {
    if (
      row === fill ||
      !isOrderAction(row) ||
      !row.ok ||
      row.coin !== fill.coin ||
      row.t_ms > fill.t_ms
    )
      continue;
    const other = legOf(row.detail);
    if (
      !other ||
      other.side !== leg.side ||
      !samePx(other.px, leg.px) ||
      other.size + 1e-9 < leg.size
    )
      continue;
    if (
      !best ||
      row.t_ms > best.t_ms ||
      (row.t_ms === best.t_ms && (row.seq ?? 0) > (best.seq ?? 0))
    )
      best = row;
  }
  return best;
}

/** The first fill after an order action that is of its market, side and price (and no larger). */
export function fillOfOrder(
  order: ExecLog,
  rows: readonly ExecLog[],
): ExecLog | null {
  const leg = legOf(order.detail);
  if (!leg) return null;
  let best: ExecLog | null = null;
  for (const row of rows) {
    if (!row.fill || row.coin !== order.coin || row.t_ms < order.t_ms) continue;
    const other = legOf(row.detail);
    if (
      !other ||
      other.side !== leg.side ||
      !samePx(other.px, leg.px) ||
      other.size > leg.size + 1e-9
    )
      continue;
    if (!best || row.t_ms < best.t_ms) best = row;
  }
  return best;
}

export interface LifeStep {
  id: "decided" | "signed" | "sent" | "ack" | "filled";
  label: string;
  /** the time as the card says it; "—" when the desk has none */
  text: string;
  /** the desk has a time for this step */
  known: boolean;
  /** what the time is counted from, or why there is none */
  note: string;
}

export interface Life {
  /** what the line is: an order action, a fill, or something that is no order */
  about: "order" | "fill" | "none";
  steps: LifeStep[];
  /** "1.37 s to fill", "never sent", or "" */
  total: string;
  /** the steps that have no time in the log, in words */
  missing: string[];
  order: ExecLog | null;
  fill: ExecLog | null;
}

/** A span of time: "61 µs", "131 ms", "1,372 ms", "12.4 s". */
export function spanText(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const abs = Math.abs(ms);
  if (abs < 1) return `${Math.round(abs * 1000)} µs`;
  if (abs < 10_000)
    return `${abs >= 100 ? Math.round(abs).toLocaleString("en-US") : abs < 10 ? abs.toFixed(1) : Math.round(abs)} ms`;
  return `${(abs / 1000).toFixed(1)} s`;
}

const dash = "—";

/** The life of the order a line is part of: from the decision to the fill, with the times the log has. */
/** How the journal writes a line's builder code (`kerf:5` is KERF's at 0.5 bps); null: none known. */
export function builderText(mark: string | null | undefined): string | null {
  if (!mark) return null;
  if (mark === "none") return "none";
  const m = /^(kerf|other):(\d+)$/.exec(mark);
  if (!m) return null;
  const tenths = Number(m[2]);
  const fee = tenths === 0 ? "fee 0" : `fee ${(tenths / 10).toFixed(1)} bps`;
  return `${m[1] === "kerf" ? "KERF" : "the bot's own"} · ${fee}`;
}

export function orderLife(row: ExecLog, rows: readonly ExecLog[]): Life {
  const none: Life = {
    about: "none",
    steps: [],
    total: "",
    missing: [],
    order: null,
    fill: null,
  };
  const isFill = row.fill === true || row.kind === "fill";
  if (!isFill && !isOrderAction(row)) return none;
  const order = isFill ? orderOfFill(row, rows) : row;
  const fill = isFill ? row : fillOfOrder(row, rows);
  const timed = order ?? (isFill ? null : row);
  const neverSent =
    !row.ok && !isFill && row.sign_us == null && row.ack_ms == null;
  const sentLess =
    timed != null && timed.sign_us == null && timed.ack_ms == null;
  const steps: LifeStep[] = [];
  const missing: string[] = [];

  if (neverSent) {
    for (const [id, label] of [
      ["decided", "decided"],
      ["signed", "signed"],
      ["sent", "sent"],
      ["ack", "answered"],
      ["filled", "filled"],
    ] as const) {
      steps.push({
        id,
        label,
        text: id === "decided" ? "0 ms" : dash,
        known: id === "decided",
        note:
          id === "decided"
            ? "refused before it was signed"
            : "the order was never sent",
      });
    }
    return {
      about: "order",
      steps,
      total: "never sent",
      missing: [],
      order: row,
      fill: null,
    };
  }

  steps.push({
    id: "decided",
    label: "decided",
    text: timed ? "0 ms" : dash,
    known: timed != null,
    note:
      timed?.decide_us != null
        ? `the decision took ${spanText(timed.decide_us / 1000)} from the market data`
        : timed
          ? "the start of this life"
          : "the order of this fill is not in the log",
  });

  const signed = timed?.sign_us;
  steps.push({
    id: "signed",
    label: "signed in",
    text: signed != null ? spanText(signed / 1000) : dash,
    known: signed != null,
    note:
      signed != null
        ? "from the handing to the signer"
        : sentLess && timed?.paper
          ? "paper: nothing is signed"
          : "no signing time in the log",
  });
  if (signed == null && !(sentLess && timed?.paper) && timed)
    missing.push("the signing time");

  const send = timed?.send_us;
  steps.push({
    id: "sent",
    label: "sent after",
    text: send != null ? spanText(send / 1000) : dash,
    known: send != null,
    note:
      send != null
        ? "from the handing to the signer to the request leaving"
        : "the log has no time for the send (the door's wait before it)",
  });
  if (send == null && timed && !(timed.paper && sentLess))
    missing.push("the time of the send");

  const ack = timed?.ack_ms;
  steps.push({
    id: "ack",
    label: "exchange answered in",
    text: ack != null ? spanText(ack) : dash,
    known: ack != null,
    note:
      ack != null
        ? "from the send to the exchange's answer"
        : timed?.paper
          ? "paper: the desk answers, not the exchange"
          : "no acknowledgement time in the log",
  });
  if (ack == null && timed && !timed.paper)
    missing.push("the acknowledgement time");

  let filledText = dash;
  let filledNote = "no fill of this order in the log";
  if (fill) {
    if (order) {
      const gap = fill.t_ms - order.t_ms;
      filledText = gap < 1 ? "with the answer" : `${spanText(gap)} after the answer`;
      filledNote = `${fill.result || "filled"} at ${deskClockMs(fill.t_ms)}`;
    } else {
      filledText = `at ${deskClockMs(fill.t_ms)}`;
      filledNote = `${fill.result || "filled"}`;
    }
  }
  steps.push({
    id: "filled",
    label: fill?.result === "maker" ? "filled by a limit order" : fill?.result === "taker" ? "filled at market" : "filled",
    text: filledText,
    known: fill != null,
    note: filledNote,
  });

  let total = "";
  if (order && fill && signed != null && ack != null)
    total = `${spanText(Math.max(signed, send ?? 0) / 1000 + ack + Math.max(0, fill.t_ms - order.t_ms))} to fill`;
  return {
    about: isFill ? "fill" : "order",
    steps,
    total,
    missing,
    order,
    fill,
  };
}

// ---- the cost of a fill ----

export interface FillCostRow {
  id: "fee" | "slippage" | "markout";
  label: string;
  /** in bps; the sign of a cost is plus */
  bps: number;
  text: string;
  /** 0..1 against the largest of the rows */
  width: number;
  /** a cost (worse than nothing), a gain, or neither */
  tone: "cost" | "gain" | "even";
}

const signedBps = (bps: number) => {
  const r = Math.round(bps * 10) / 10;
  return r === 0
    ? "0.0 bps"
    : `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(1)} bps`;
};

/** The notional of a fill line ("... ($1499.57)"), or null. */
function notionalOf(detail: string): number | null {
  const m = /\(\$([0-9,]+\.?[0-9]*)\)/.exec(detail);
  const value = m ? Number(m[1].replace(/,/g, "")) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** What a fill cost, from its own line: its fees in bps of its notional, its slippage against the mid at the send, its 30 s markout. A fill that has none of them has no rows. */
export function fillCost(row: ExecLog): FillCostRow[] {
  if (!row.fill) return [];
  const rows: Omit<FillCostRow, "width">[] = [];
  const notional = notionalOf(row.detail);
  if (row.fee_usd != null && notional != null) {
    const bps = (row.fee_usd / notional) * 10_000;
    rows.push({
      id: "fee",
      label: "Fees",
      bps,
      text: `${Math.abs(bps) < 0.05 ? "0.0" : bps.toFixed(1)} bps`,
      tone: bps > 0.05 ? "cost" : bps < -0.05 ? "gain" : "even",
    });
  }
  if (row.slip_bps != null)
    rows.push({
      id: "slippage",
      label: "vs mid at send",
      bps: row.slip_bps,
      text: signedBps(row.slip_bps),
      tone:
        row.slip_bps > 0.05 ? "cost" : row.slip_bps < -0.05 ? "gain" : "even",
    });
  if (row.m30_bps != null)
    rows.push({
      id: "markout",
      label: "markout 30 s",
      bps: -row.m30_bps,
      text: signedBps(row.m30_bps),
      tone: row.m30_bps < -0.05 ? "cost" : row.m30_bps > 0.05 ? "gain" : "even",
    });
  const largest = Math.max(0, ...rows.map((entry) => Math.abs(entry.bps)));
  return rows.map((entry) => ({
    ...entry,
    width: largest > 0 ? Math.min(1, Math.abs(entry.bps) / largest) : 0,
  }));
}
