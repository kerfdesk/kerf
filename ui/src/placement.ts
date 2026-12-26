// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Where an order or a task lives. ON-EXCHANGE: it rests on Hyperliquid and keeps working with KERF
// closed (resting limit orders, the exchange SL / TP, a Breakout entry with the exchange trigger).
// LOCAL: it lives in KERF and stops when KERF closes (Smart Maker re-quoting, Passive TWAP, a local
// Breakout trigger, the Position Protector's moves, iceberg refills, price alerts, HIP-3 Guard oracle
// stops, strategies, rules). The badges say so in a few characters and the tooltip gives the one-line
// reason; in paper mode the badge still says where it would live. No DOM and no React in here, so it is
// tested on its own (tests/placement.test.mjs).

import type { EntrySnapshot, Order } from "./types";

export type Placement = "exchange" | "local";

export interface PlacementInfo {
  placement: Placement;
  /** the badge's word in a roomy place */
  label: "On-exchange" | "Local";
  /** the same in a dense cell (a table row) */
  short: "Exch" | "Local";
  /** on a chart's level line */
  chart: "EX" | "LOC";
  /** why, in one line */
  reason: string;
}

const info = (placement: Placement, reason: string): PlacementInfo =>
  placement === "exchange" ? { placement, label: "On-exchange", short: "Exch", chart: "EX", reason } : { placement, label: "Local", short: "Local", chart: "LOC", reason };

export const EXCHANGE_NOTE = "Rests on Hyperliquid: it keeps working if KERF closes or the internet drops.";
export const LOCAL_NOTE = "Lives in KERF: it stops when KERF closes.";

/** What kind of task a card or a row is. */
export type TaskKind = "maker" | "split" | "twap" | "ladder" | "entry" | "iceberg" | "protector" | "pair" | "reverse" | "alert" | "guard-stop" | "strategy" | "rule" | "stop";

const TASKS: Record<Exclude<TaskKind, "entry">, PlacementInfo> = {
  maker: info("local", "Smart Maker re-quotes the order as the book moves: KERF does that, so it stops when KERF closes."),
  split: info("local", "A split Smart Maker re-quotes each share as the books move: KERF does that, so it stops when KERF closes."),
  twap: info("local", "Passive TWAP releases each slice on a timer in KERF: it stops when KERF closes."),
  ladder: info("exchange", "The ladder's levels are resting limit orders on Hyperliquid. Moving the grid is KERF's."),
  iceberg: info("local", "KERF places each slice after the one before it fills. The slice on the book now rests on Hyperliquid, the refills are KERF's."),
  protector: info("local", "Auto-BE and the trailing stop are moved by KERF: they stop when KERF closes. The stop itself stays on Hyperliquid where it is."),
  pair: info("local", "A pair's entry, hedge and exit are driven by KERF: they stop when KERF closes."),
  reverse: info("local", "A reverse closes and re-opens in steps driven by KERF."),
  alert: info("local", "A price alert is watched by KERF: it does not fire when KERF is closed."),
  "guard-stop": info("local", "A HIP-3 Guard oracle stop is watched by KERF against the oracle price: it does not act when KERF is closed."),
  strategy: info("local", "A strategy runs in KERF, bar by bar: it stops when KERF closes."),
  rule: info("local", "A rule is judged in KERF: it does not fire when KERF is closed."),
  stop: info("exchange", "The exchange SL / TP is a trigger order on Hyperliquid: it protects the position even if KERF closes or the internet drops."),
};

/** A Breakout entry: with the exchange trigger it rests on Hyperliquid, with a local one KERF watches the price. */
export function placementOfEntry(entry: Pick<EntrySnapshot, "trigger_mode" | "on_exchange">): PlacementInfo {
  if (entry.trigger_mode === "exchange" && entry.on_exchange !== false) return info("exchange", "The trigger rests on Hyperliquid: the entry fires even if KERF closes.");
  if (entry.trigger_mode === "exchange") return info("local", "The exchange trigger is not acknowledged yet: until it is, KERF watches the price.");
  return info("local", "A local trigger: KERF watches the price and sends the order, so it stops when KERF closes.");
}

export function placementOfTask(kind: Exclude<TaskKind, "entry">): PlacementInfo {
  return TASKS[kind];
}

/**
 * The row of an order, by who owns it: a trigger order (an exchange SL / TP) and a resting order of a
 * ladder, an iceberg's slice, a 1-click or an earlier session rest on Hyperliquid; an order a Smart
 * Maker, a Passive TWAP, a pair or a reverse keeps re-quoting is KERF's. An owner it does not know
 * gets no badge rather than a guess.
 */
export function placementOfOrder(order: Pick<Order, "owner" | "tpsl" | "trigger_px">): PlacementInfo | null {
  if (order.tpsl || order.trigger_px) return info("exchange", order.tpsl === "sl" ? "An exchange stop-loss: a trigger order on Hyperliquid." : order.tpsl === "tp" ? "An exchange take-profit: a trigger order on Hyperliquid." : "A trigger order on Hyperliquid.");
  const owner = order.owner;
  if (owner === "manual") return info("exchange", "A resting limit order you placed (1-click): it stays on Hyperliquid with KERF closed.");
  if (owner.startsWith("bot#")) return info("exchange", "An order of a bot connected to the desk (Bots, F8): it rests on Hyperliquid, and the bot moves and cancels it.");
  if (owner.startsWith("earlier#")) return info("exchange", "A resting order of an earlier session: it rests on Hyperliquid, KERF no longer manages it.");
  if (owner.startsWith("ladder#")) return info("exchange", "A level of a scaled ladder: a resting limit order on Hyperliquid.");
  if (owner.startsWith("iceberg#")) return info("exchange", "The slice of an iceberg on the book now: it rests on Hyperliquid. The refills are KERF's.");
  if (owner.startsWith("chase#")) return TASKS.maker;
  if (owner.startsWith("split#")) return TASKS.split;
  if (owner.startsWith("twap#")) return TASKS.twap;
  if (owner.startsWith("pair#")) return TASKS.pair;
  // a task of this number is in none of the state's lists (`withTaskOwners`): which tool works the order is not known, that KERF does is
  if (owner.startsWith("engine#")) return info("local", "An order one of KERF's tasks works: the task moves it and cancels it.");
  if (owner.startsWith("reverse#")) return TASKS.reverse;
  if (owner.startsWith("entry#")) return info("local", "The order of a Breakout entry, placed by KERF when its level crossed.");
  return null;
}

/** The lists of the state that hold a task, and the word an order's owner is written with for each. */
const OWNER_WORD = { chases: "chase", routers: "split", twaps: "twap", ladders: "ladder", entries: "entry", icebergs: "iceberg", pairs: "pair", reverses: "reverse" } as const;
type TaskLists = { readonly [K in keyof typeof OWNER_WORD]?: readonly { id: number }[] | null };

/**
 * The owner of an order as the page reads it (L-11). KERF writes the owner of a resting order from the order's own id, which carries the
 * number of its task and not its kind: "engine#5". The task is in the same state, in the list of its kind (the ladder #5), so the order is
 * "ladder#5": what the page goes by when it says where an order lives, draws a ladder's levels with the ladder and not twice, and marks a
 * Smart Maker's order on the chart. A real desk said of a ladder's resting levels "in KERF" on the chart and "Local: a pair's entry, hedge
 * and exit" in Orders, beside "on exchange" on the ladder's own card. A number in no list stays "engine#5".
 */
export function taskOwners(state: TaskLists): (owner: string) => string {
  const kinds = new Map<string, string>();
  for (const [list, word] of Object.entries(OWNER_WORD) as [keyof typeof OWNER_WORD, string][]) for (const task of state[list] ?? []) kinds.set(String(task.id), word);
  return (owner) => {
    const id = /^engine#(\d+)$/.exec(owner)?.[1];
    const word = id === undefined ? undefined : kinds.get(id);
    return word ? `${word}#${id}` : owner;
  };
}

/** The state with every order's owner written by its task (`taskOwners`); the same object when no owner changes. */
export function withTaskOwners<S extends TaskLists & { orders: readonly { owner: string }[] }>(state: S): S {
  if (!state.orders.some((order) => order.owner.startsWith("engine#"))) return state;
  const named = taskOwners(state);
  return { ...state, orders: state.orders.map((order) => (named(order.owner) === order.owner ? order : { ...order, owner: named(order.owner) })) };
}

/** The tooltip of a badge: the word, the reason, and in paper mode where it would live. */
export function placementTitle(p: PlacementInfo, paper: boolean): string {
  const lines = [`${p.label}: ${p.reason}`, p.placement === "exchange" ? EXCHANGE_NOTE : LOCAL_NOTE];
  if (paper) lines.push("paper: nothing is sent to the exchange, this is where it would live on a live desk");
  return lines.join("\n");
}

/** The suffix a chart level's label carries: "SL · EX". */
export function chartLabel(label: string, placement: Placement | undefined): string {
  if (!placement) return label;
  return `${label} · ${placement === "exchange" ? "EX" : "LOC"}`;
}
