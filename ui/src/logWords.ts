// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A line of the execution log as a sentence: "Bought 0.01662 at 60,157 · $999.81", what came of it, and who did it. The Journal of Review and the
// Execution of the strip say a line with these same words. The line as the log has it (ioc, Gtc, oid, "resting") is for the tooltip: `exactLine`.
// No DOM, no React and no store in here. Erasable TypeScript only. Tested in tests/v130-review-pages.test.mjs.

import { pxText } from "./format.ts";
import type { ExecLog } from "./types.ts";

export type EngineGroup =
  "manual" | "smart maker" | "ladders" | "stops" | "twap" | "bots" | "other";

/** Which kind of engine wrote a line, by its owner (`manual`, `chase#3`, `ladder#2`, `stop#1`, `twap#1`, `bot#4` ...). */
export function engineGroup(owner: string): EngineGroup {
  // "market#3": a market order with a stop (`taskOwners`), pressed by the person as any market order is
  if (owner === "manual" || owner.startsWith("market#")) return "manual";
  if (owner.startsWith("chase#") || owner.startsWith("split#"))
    return "smart maker";
  if (owner.startsWith("ladder#")) return "ladders";
  if (owner.startsWith("stop#") || owner.startsWith("protect#")) return "stops";
  if (owner.startsWith("twap#")) return "twap";
  if (owner.startsWith("bot#")) return "bots";
  return "other";
}

const SOURCE: Partial<Record<EngineGroup, string>> = {
  manual: "By hand",
  "smart maker": "Smart Maker",
  ladders: "Ladder",
  stops: "Stop",
  twap: "TWAP",
  bots: "Bot",
};

/** The tasks whose fills the core books as "engine#<number>". Their names, where the groups of the filter have none. */
const TASK_NAME: Record<string, string> = { iceberg: "Iceberg", entry: "Breakout", pair: "Pair", carry: "Carry", basket: "Basket" };
/** The core's line of a task that takes at once: a market order with the form's stop goes as such a task (src/hotkeyActions.ts `sendMarket`). */
const AT_ONCE = "taking what is left: urgency Now";
const TASK = /^(?:chase|split|ladder|twap|iceberg|entry|pair|carry|basket)#(\d+)$/;

/**
 * Who a line belongs to. A fill of an order KERF works carries the number of the task and not its kind ("engine#1"): the kind is in the task's own
 * lines ("chase#1"). The numbers start again with every session, so the last such line before the fill is the one, or the next one after it.
 * A task that takes at once is a market order and says so: "market#1", not the Smart Maker the person did not press.
 */
export function taskOwners(rows: readonly (Pick<ExecLog, "owner" | "t_ms"> & Partial<Pick<ExecLog, "detail" | "kind">>)[]): (row: Pick<ExecLog, "owner" | "t_ms">) => string {
  const by = new Map<string, { t: number; owner: string }[]>();
  // by task: when one took at once, and when one of its number rested an order (a Smart Maker of a later session, whose numbers start again)
  const took = new Map<string, number[]>();
  const rested = new Map<string, number[]>();
  for (const row of rows) {
    if (!row.owner.startsWith("chase#")) continue;
    const times = row.detail?.startsWith(AT_ONCE) ? took : row.kind === "place" ? rested : null;
    times?.set(row.owner, [...(times.get(row.owner) ?? []), row.t_ms]);
  }
  // the order of a market task and the line that says it takes are of one moment, in either order
  const atMarket = (owner: string, t: number): boolean => (took.get(owner) ?? []).some((at) => at <= t + 1000 && !(rested.get(owner) ?? []).some((r) => r > at && r <= t));
  const named = (owner: string, t: number): string => (atMarket(owner, t) ? owner.replace("chase#", "market#") : owner);
  for (const row of rows) {
    const id = TASK.exec(row.owner)?.[1];
    if (id) by.set(id, [...(by.get(id) ?? []), { t: row.t_ms, owner: row.owner }]);
  }
  for (const lines of by.values()) lines.sort((a, b) => a.t - b.t);
  return (row) => {
    const id = /^engine#(\d+)$/.exec(row.owner)?.[1];
    const lines = id ? by.get(id) : undefined;
    if (!lines) return named(row.owner, row.t_ms);
    return named((lines.filter((line) => line.t <= row.t_ms).pop() ?? lines[0]).owner, row.t_ms);
  };
}

/** Who made a line, in the words of the page: "By hand", "Smart Maker #3"; an owner without a name of its own stays as the log has it. */
export function sourceName(owner: string): string {
  const at = owner.indexOf("#");
  const kind = at < 0 ? owner : owner.slice(0, at);
  // the task's own lines are not in the log any more: it was worked by KERF, which tool is not known
  const name = kind === "engine" ? "Order worked by KERF" : kind === "market" ? "Market" : (SOURCE[engineGroup(owner)] ?? TASK_NAME[kind]);
  if (!name) return owner;
  return at < 0 ? name : `${name} #${owner.slice(at + 1)}`;
}

/** The side word a line opens with (BUY or SELL) and the rest of the text. */
export function splitSide(text: string): {
  side: "buy" | "sell" | null;
  rest: string;
} {
  const m = /^(BUY|SELL)\b\s*/.exec(text);
  return m
    ? { side: m[1] === "BUY" ? "buy" : "sell", rest: text.slice(m[0].length) }
    : { side: null, rest: text };
}

/** What a kind of line did, in words. A kind that is not here is said by its own name. */
const DID: Record<string, string> = {
  ioc: "Sent at market:",
  place: "Placed:",
  modify: "Moved:",
  move: "Moved:",
  cancel: "Canceled:",
  cancels: "Canceled:",
  close: "Close:",
  fill: "",
};

/** A stop or a take-profit going to rest, as the core writes it: "STOP SELL 0.0021 trigger 46666 (market, limit 41999) reduce-only, rests on Hyperliquid". */
const STOP_LINE = /^(STOP|TAKE-PROFIT) (BUY|SELL) (\S+) trigger ([\d.]+) \(market(?:, limit ([\d.]+))?\)(.*)$/;
/** 46666 as 46,666; a price with a point keeps its decimals. */
const thousands = (price: string): string => price.replace(/^\d{4,}/, (whole) => whole.replace(/\B(?=(?:\d{3})+$)/g, ","));

/** One line of the log as a sentence: what was done, the side, the rest. The line as the log has it is the tooltip's. */
export function happened(row: Pick<ExecLog, "kind" | "detail"> & Partial<Pick<ExecLog, "paper">>): { did: string; side: "buy" | "sell" | null; sideWord: string; rest: string } {
  const stop = row.kind === "trigger" ? STOP_LINE.exec(row.detail) : null;
  if (stop) {
    const [, what, way, size, at, limit, tail] = stop;
    const side = way === "BUY" ? "buy" : "sell";
    // a simulated stop rests on no exchange
    const where = (row.paper ? tail.replace(/,? rests on Hyperliquid/, "") : tail).replace(/^ /, "");
    return { did: what === "STOP" ? "Stop set:" : "Take-profit set:", side, sideWord: side, rest: `${size} at ${thousands(at)}${limit ? `, no worse than ${thousands(limit)}` : ""}${where ? `, ${where}` : ""}` };
  }
  // an order at market has one price in the log, its limit: the worst it may fill at. "Sent at market: buy 0.0021 at 47,797" stood over a fill at 47,559 (24.12)
  const { side, rest } = splitSide(row.kind === "ioc" && !/ cap [\d.,]+/.test(row.detail) ? row.detail.replace(/ @ (?=[\d.,]+)/, " cap ") : row.detail);
  const fill = row.kind === "fill";
  // a line that opens with its own kind ("funding -$0.02 on ...") says it once
  const named = row.detail.toLowerCase().startsWith(row.kind);
  const did = DID[row.kind] ?? (named ? "" : `${row.kind[0]?.toUpperCase() ?? ""}${row.kind.slice(1)}:`);
  return {
    did,
    side,
    sideWord: side === null ? "" : fill ? (side === "buy" ? "Bought" : "Sold") : side,
    rest: rest
      .replace(/ @ /g, " at ")
      .replace(/\b1 orders\b/g, "1 order")
      .replace(/ cap (?=[\d.,]+)/, ", no worse than ")
      .replace(/ (?:Ioc|Alo|Gtc)\b/g, "")
      .replace(/ \((\$[\d.,]+)\)$/, " · $1")
      .replace(/\boid (?=\d)/g, "order ")
      // the number an order has before the exchange gives it one: 34 characters of no use in a sentence (the tooltip has it)
      .replace(/^cloid 0x[0-9a-f]+$/, "its order")
      // the average of a fill at several levels comes with every digit of the division (1562.39177083): six figures of it, as everywhere (`pxText`)
      .replace(/(\bat |\bthan |\(was )(\d+\.\d+)(?![\d.,]*\d)/g, (_, before: string, price: string) => before + pxText(price))
      // a price, the one it was before a move and a sum read as they do everywhere else on the desk: 60,157, (was 60,168) and $1,200.00
      .replace(/(\bat |\bthan |\(was |\$)(\d{4,})/g, (_, before: string, whole: string) => before + whole.replace(/\B(?=(?:\d{3})+$)/g, ",")),
  };
}

/** The answer in plain words where the log has a short term for it; any other text, a refusal above all, stays word for word. */
export function resultWords(result: string): string {
  if (/^resting(?: oid \d+)?$/.test(result)) return "waiting in the book";
  if (result === "maker") return "filled by a limit order";
  if (result === "taker") return "filled at market";
  if (result === "canceled") return "cancelled";
  const filled = /^filled (\S+)(?: of (\S+))? @ ([\d.]+)$/.exec(result);
  if (filled) return filled[2] ? `filled ${filled[1]} of ${filled[2]} at ${pxText(filled[3])}, the rest cancelled` : `filled ${filled[1]} at ${pxText(filled[3])}`;
  return result;
}

/** The line as the log has it, for the tooltip of its sentence: the kind, the owner, the text with its order types and numbers, the answer. */
export const exactLine = (row: Pick<ExecLog, "kind" | "owner" | "detail" | "result">): string =>
  `${row.kind} · ${row.owner}\n${row.detail}${row.result ? `\n${row.result}` : ""}`;
