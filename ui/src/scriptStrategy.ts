// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Strategies the desk runs from a script: the form that starts one (and the limits it must have),
// the words the start dialog and the list use, and what the header chip says. No DOM and no React in
// here, so it is tested on its own (tests/script-strategy.test.mjs).

import type { CandleInterval } from "./types";
import type { StrategyEntry, StrategyExit, StrategyLimits, StrategyMode, StrategyStartBody, StrategyStatus, StrategyView } from "./scriptTypes.ts";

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
  { value: "flatten", label: "Flatten", title: "leaves at once with a reduce-only immediate order" },
];

export const MODES: { value: StrategyMode; label: string; title: string }[] = [
  { value: "trade", label: "Trade", title: "the strategy places its orders itself, within its three limits" },
  { value: "propose", label: "Propose", title: "the strategy places nothing: each order it would place is a proposal that waits in PROPOSALS for you to confirm" },
];

/** What a proposal can be: the desk's queue has a Smart Maker and a Chase Exit for a strategy, no market order and no scaled entry. */
export const PROPOSE_ENTRY: StrategyEntry = "smart_maker";
export const PROPOSE_EXIT: StrategyExit = "chase_close";

/**
 * Why a script cannot run in Propose mode, or null (L-9). KERF refuses the start for these two reasons (script_runner.rs); the page says
 * them before the dialog, so no button of the page ends in a refusal it could have known. A proposal carries an exchange stop and no
 * take-profit: a script that sets one cannot propose. `settings`: what the script's last run set, when it ran as it stands; without it the
 * text itself is read (a line that calls take_profit_pct and is not a comment).
 */
export function proposeBlock(source: string, settings?: { take_profit_pct?: number | null; stop_loss_pct?: number | null } | null): string | null {
  const target = settings ? settings.take_profit_pct != null : /^[ \t]*take_profit_pct\s*\(/m.test(source);
  if (target) return "This script sets take_profit_pct: a proposal carries an exchange stop but no take-profit. Take that line out and let exit_long / exit_short close the trade, or run the script in Trade mode.";
  if (settings && typeof settings.stop_loss_pct === "number" && settings.stop_loss_pct >= 50) return "This script's stop_loss_pct is 50% or more: a proposal's stop is below 50%. Lower it, or run the script in Trade mode.";
  return null;
}

/** One line under the mode control: what the chosen mode means. */
export function modeMeaning(mode: StrategyMode): string {
  return mode === "propose" ? "Asks, does not place. Each order it would place waits in PROPOSALS until you confirm it." : "Places its own orders, within the three limits.";
}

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
  /** trade: it places its orders; propose: each is a proposal you confirm */
  mode: StrategyMode;
  entry: StrategyEntry;
  exit: StrategyExit;
  /** empty: the script's own `order_usd` */
  orderUsd: string;
  maxNotional: string;
  maxTrades: string;
  kill: string;
}

export function emptyStrategyForm(name: string, coin: string, interval: CandleInterval): StrategyForm {
  return { name, coin, interval, mode: "trade", entry: "smart_maker", exit: "chase_close", orderUsd: "", maxNotional: "", maxTrades: "", kill: "" };
}

/** What changes when the mode does. Propose takes the entry and exit a proposal can be (the core refuses the others), so they are set at once. */
export function modePatch(mode: StrategyMode): Partial<StrategyForm> {
  return mode === "propose" ? { mode, entry: PROPOSE_ENTRY, exit: PROPOSE_EXIT } : { mode };
}

export interface FormProblems {
  name: string | null;
  coin: string | null;
  mode: string | null;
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
    mode: form.mode === "propose" && (form.entry !== PROPOSE_ENTRY || form.exit !== PROPOSE_EXIT) ? "Propose mode needs a Smart Maker entry and a Chase Close exit: a proposal cannot be a Scaled Entry, an IOC order or FLATTEN" : null,
    orderUsd: form.orderUsd.trim() === "" ? null : Number.isFinite(order) && order >= MIN_NOTIONAL_USD && (!(notional > 0) || order <= notional) ? null : "Order size: $10 to the Max notional",
    maxNotional: form.maxNotional.trim() !== "" && Number.isFinite(notional) && notional >= MIN_NOTIONAL_USD && notional <= MAX_NOTIONAL_USD ? null : `Max notional: $${MIN_NOTIONAL_USD} to $${MAX_NOTIONAL_USD.toLocaleString("en-US")}`,
    maxTrades: form.maxTrades.trim() !== "" && Number.isInteger(trades) && trades >= 1 && trades <= MAX_TRADES_PER_HOUR ? null : `Trades / hour: 1 to ${MAX_TRADES_PER_HOUR}`,
    kill: form.kill.trim() !== "" && Number.isFinite(kill) && kill > 0 ? null : "Kill at loss: above $0",
  };
}

/** The first problem of the form, or null when it can be started. */
export function strategyProblem(form: StrategyForm, running: readonly Pick<StrategyView, "coin" | "status">[] = []): string | null {
  const problems = formProblems(form, running);
  return problems.name ?? problems.coin ?? problems.mode ?? problems.maxNotional ?? problems.maxTrades ?? problems.kill ?? problems.orderUsd;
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
    // a body of a strategy that trades is what it always was: no `mode`
    ...(form.mode === "propose" ? { mode: "propose" as const } : {}),
  };
}

// ---- the list and the chip ----

export function runningCount(strategies: readonly Pick<StrategyView, "status">[] | null | undefined): number {
  return (strategies ?? []).filter((s) => s.status === "running").length;
}

/** The header chip: "2 STRATEGIES"; null while none runs. */
export function strategiesChip(strategies: readonly Pick<StrategyView, "status" | "name" | "coin" | "mode">[] | null | undefined, live: boolean): { label: string; title: string; tone: "live" | "paper" } | null {
  const running = (strategies ?? []).filter((s) => s.status === "running");
  if (running.length === 0) return null;
  const named = (list: typeof running) => list.map((s) => `${s.name} on ${s.coin}`).join(", ");
  const placing = running.filter((s) => s.mode !== "propose");
  const proposing = running.filter((s) => s.mode === "propose");
  // only the strategies that place orders make a LIVE desk's chip a warning: one that proposes waits for you
  const warning = !live ? "" : proposing.length === 0 ? "The desk is Live: these place real orders. " : placing.length === 0 ? "They only propose: nothing is placed until you confirm. " : `The desk is Live: ${named(placing)} place real orders; ${named(proposing)} only propose. `;
  return {
    label: running.length === 1 ? "1 strategy" : `${running.length} strategies`,
    title: `${named(running)}. ${warning}Click to open the SCRIPTS tab.`,
    tone: live && placing.length > 0 ? "live" : "paper",
  };
}

/** Running ones first, then the newest. */
export function sortStrategies<T extends Pick<StrategyView, "id" | "status">>(strategies: readonly T[]): T[] {
  return [...strategies].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.id - a.id);
}

export const STATUS_LABEL: Record<StrategyStatus, string> = { running: "Running", stopped: "Stopped", killed: "Killed", failed: "Failed" };

/**
 * The word on a strategy's card. After Stop & flatten, and when its loss limit is hit, a strategy tries its close for up to five
 * polls before it is gone: for those seconds the card said "Running" of a strategy that trades no more (LEDGER 166).
 */
export function statusWord(s: Pick<StrategyView, "status" | "closing">): string {
  return s.status === "running" && s.closing === true ? "Closing" : STATUS_LABEL[s.status];
}

/** A strategy that is closing has been asked to stop already: its Stop buttons are not there to press again. */
export function stopOffered(s: Pick<StrategyView, "status" | "closing">): boolean {
  return s.status === "running" && s.closing !== true;
}

/** The chip of a strategy's status: running graphite, killed and failed in the loss color. */
export function statusTone(status: StrategyStatus): "run" | "end" | "bad" {
  return status === "running" ? "run" : status === "stopped" ? "end" : "bad";
}

/** What a strategy of this mode places: the words of its card. */
export function modeBadge(mode: StrategyMode | undefined): { label: string; title: string } {
  return mode === "propose" ? { label: "Proposes", title: "It places nothing: each order it would place is a proposal that waits in PROPOSALS for you to confirm." } : { label: "Trades", title: "It places its own orders, within its three limits." };
}

/** "long 0.5", "short 2", "flat". */
export function positionText(position: number): string {
  if (position === 0 || !Number.isFinite(position)) return "flat";
  return `${position > 0 ? "long" : "short"} ${Math.abs(position)}`;
}

/** What a strategy that proposes does, said in the start dialog. */
export const PROPOSE_SEMANTICS: string[] = [
  "It is evaluated once per closed bar after it starts; the bars before the start are not acted on.",
  "A signal becomes a proposal with its numbers: a Smart Maker entry (the script's stop is the exchange stop) or a Chase Exit of the whole position. A script with a take-profit does not run in this mode.",
  "It never places an order. A proposal waits in PROPOSALS and expires if nobody decides; the limits are in Setup, Feeds & MCP.",
  "A proposal that is rejected, expired or refused leaves it flat. It asks again on a later signal, one proposal at a time.",
  "At its kill amount it stops and asks to close the position; it closes nothing itself.",
  "CANCEL ALL and FLATTEN ALL stop every strategy and take back what it asked for.",
];

/** The text of the confirmation, which says in plain words that a LIVE desk places real orders. */
export function startWarning(live: boolean): string {
  return live ? "The desk is Live: this strategy places real orders on the exchange." : "The desk is in Paper mode: this strategy trades on paper. In Live it would place real orders.";
}

/** The line under the start dialog of a strategy that proposes. */
export function proposeWarning(live: boolean): string {
  return live ? "The desk is Live: nothing is placed until you confirm each proposal. A proposal you do not decide expires." : "The desk is in Paper mode: proposals wait for you, or are confirmed at once when Auto-confirm in Paper is on (Setup, Feeds & MCP).";
}
