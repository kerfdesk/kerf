// Strategies the desk runs from a script: the form that starts one (and the limits it must have),
// the words the start dialog and the list use, and what the header chip says. No DOM and no React in
// here, so it is tested on its own (tests/script-strategy.test.mjs).

import type { CandleInterval } from "./types";
import type { StrategyEntry, StrategyExit, StrategyLimits, StrategyStartBody, StrategyStatus, StrategyView } from "./scriptTypes.ts";

/** The core's limits (crates/kerf/src/script_runner.rs). */
export const MAX_STRATEGIES = 4;
export const MIN_NOTIONAL_USD = 10;
export const MAX_NOTIONAL_USD = 1_000_000;
export const MAX_TRADES_PER_HOUR = 60;

export const ENTRY_MODES: { value: StrategyEntry; label: string; title: string }[] = [
  { value: "smart_maker", label: "Smart Maker", title: "enters with a post-only order that chases the touch" },
  { value: "scaled", label: "Scaled Entry", title: "enters with 5 orders from the touch to 50 bps away" },
  { value: "ioc", label: "IOC", title: "enters at once with an immediate-or-cancel order, its price capped" },
];

export const EXIT_MODES: { value: StrategyExit; label: string; title: string }[] = [
  { value: "chase_close", label: "Chase Close", title: "leaves with a reduce-only order that chases the touch" },
  { value: "flatten", label: "FLATTEN", title: "leaves at once with a reduce-only immediate order" },
];

/** What a strategy does, said in the start dialog. */
export const STRATEGY_SEMANTICS: string[] = [
  "It is evaluated once per closed bar after it starts; the bars before the start are not acted on.",
  "It enters with the mode chosen here and puts the script's stop and target on the exchange, and leaves with the exit mode.",
  "It never holds more than the max notional and makes at most the trades an hour allowed.",
  "When its P&L falls the kill amount below its best, it FLATTENS its position and stops (killed).",
  "CANCEL ALL and FLATTEN ALL stop every strategy.",
];

export interface StrategyForm {
  name: string;
  coin: string;
  interval: CandleInterval;
  entry: StrategyEntry;
  exit: StrategyExit;
  /** empty: the script's own `order_usd` */
  orderUsd: string;
  maxNotional: string;
  maxTrades: string;
  kill: string;
}

export function emptyStrategyForm(name: string, coin: string, interval: CandleInterval): StrategyForm {
  return { name, coin, interval, entry: "smart_maker", exit: "chase_close", orderUsd: "", maxNotional: "", maxTrades: "", kill: "" };
}

export interface FormProblems {
  name: string | null;
  coin: string | null;
  orderUsd: string | null;
  maxNotional: string | null;
  maxTrades: string | null;
  kill: string | null;
}

/** What is wrong with each field, in the core's words; null where it is fine. A limit left empty is wrong. */
export function formProblems(form: StrategyForm, running: readonly Pick<StrategyView, "coin" | "status">[] = []): FormProblems {
  const notional = Number(form.maxNotional);
  const trades = Number(form.maxTrades);
  const kill = Number(form.kill);
  const order = Number(form.orderUsd);
  const active = running.filter((s) => s.status === "running");
  return {
    name: form.name.trim() === "" ? "a strategy needs a name" : null,
    coin: form.coin === "" ? "pick a market" : active.some((s) => s.coin === form.coin) ? "a strategy already trades this market" : active.length >= MAX_STRATEGIES ? `at most ${MAX_STRATEGIES} strategies run at once` : null,
    orderUsd: form.orderUsd.trim() === "" ? null : Number.isFinite(order) && order >= MIN_NOTIONAL_USD && (!(notional > 0) || order <= notional) ? null : "order_usd is $10 to the strategy's max_notional_usd",
    maxNotional: form.maxNotional.trim() !== "" && Number.isFinite(notional) && notional >= MIN_NOTIONAL_USD && notional <= MAX_NOTIONAL_USD ? null : `max_notional_usd is $${MIN_NOTIONAL_USD} to $${MAX_NOTIONAL_USD}`,
    maxTrades: form.maxTrades.trim() !== "" && Number.isInteger(trades) && trades >= 1 && trades <= MAX_TRADES_PER_HOUR ? null : `max_trades_per_hour is 1 to ${MAX_TRADES_PER_HOUR}`,
    kill: form.kill.trim() !== "" && Number.isFinite(kill) && kill > 0 ? null : "kill_on_drawdown_usd is a loss above $0",
  };
}

/** The first problem of the form, or null when it can be started. */
export function strategyProblem(form: StrategyForm, running: readonly Pick<StrategyView, "coin" | "status">[] = []): string | null {
  const problems = formProblems(form, running);
  return problems.name ?? problems.coin ?? problems.maxNotional ?? problems.maxTrades ?? problems.kill ?? problems.orderUsd;
}

/** The start request of a valid form; null while the form has a problem. */
export function startBody(form: StrategyForm, source: string, inputs: Record<string, number>, running: readonly Pick<StrategyView, "coin" | "status">[] = []): StrategyStartBody | null {
  if (strategyProblem(form, running)) return null;
  const limits: StrategyLimits = { max_notional_usd: Number(form.maxNotional), max_trades_per_hour: Number(form.maxTrades), kill_on_drawdown_usd: Number(form.kill) };
  return {
    name: form.name.trim(),
    source,
    coin: form.coin,
    interval: form.interval,
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    limits,
    entry: form.entry,
    exit: form.exit,
    ...(form.orderUsd.trim() !== "" ? { order_usd: Number(form.orderUsd) } : {}),
  };
}

// ---- the list and the chip ----

export function runningCount(strategies: readonly Pick<StrategyView, "status">[] | null | undefined): number {
  return (strategies ?? []).filter((s) => s.status === "running").length;
}

/** The header chip: "2 STRATEGIES"; null while none runs. */
export function strategiesChip(strategies: readonly Pick<StrategyView, "status" | "name" | "coin">[] | null | undefined, live: boolean): { label: string; title: string; tone: "live" | "paper" } | null {
  const running = (strategies ?? []).filter((s) => s.status === "running");
  if (running.length === 0) return null;
  const names = running.map((s) => `${s.name} on ${s.coin}`).join(", ");
  return {
    label: running.length === 1 ? "1 STRATEGY" : `${running.length} STRATEGIES`,
    title: `${names}. ${live ? "The desk is LIVE: these place real orders. " : ""}Click to open the SCRIPTS tab.`,
    tone: live ? "live" : "paper",
  };
}

/** Running ones first, then the newest. */
export function sortStrategies<T extends Pick<StrategyView, "id" | "status">>(strategies: readonly T[]): T[] {
  return [...strategies].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.id - a.id);
}

export const STATUS_LABEL: Record<StrategyStatus, string> = { running: "RUNNING", stopped: "STOPPED", killed: "KILLED", failed: "FAILED" };

/** The chip of a strategy's status: running graphite, killed and failed in the loss color. */
export function statusTone(status: StrategyStatus): "run" | "end" | "bad" {
  return status === "running" ? "run" : status === "stopped" ? "end" : "bad";
}

/** "long 0.5", "short 2", "flat". */
export function positionText(position: number): string {
  if (position === 0 || !Number.isFinite(position)) return "flat";
  return `${position > 0 ? "long" : "short"} ${Math.abs(position)}`;
}

/** The text of the confirmation, which says in plain words that a LIVE desk places real orders. */
export function startWarning(live: boolean): string {
  return live ? "The desk is LIVE: this strategy places real orders on the exchange." : "The desk is in PAPER mode: this strategy trades on paper. In LIVE it would place real orders.";
}
