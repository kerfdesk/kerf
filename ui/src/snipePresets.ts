// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Anti-Snipe Shield: a few safe rules for the moments a leading venue moves before Hyperliquid does, ready to switch on
// in Setup, Risk & Execution. A preset is an ordinary rule (the Rules tab lists it, edits it and counts its fires); this
// file only knows what each one is made of and how to find it again by its name. All of them are off until the person
// switches one on, and they need the read-only market feeds. No DOM and no React in here, so it is tested on its own
// (tests/anti-snipe.test.mjs).

import { MAX_MOVE_BPS, MAX_MOVE_WINDOW_MS, MAX_PAUSE_S, MIN_MOVE_BPS, MIN_MOVE_WINDOW_MS } from "./rules.ts";
import type { MakerScope, MoveDirection, RefVenue, Rule, RuleAction, RulesView, RuleView } from "./types";

export type SnipePresetId = "btc-shock" | "eth-shock" | "coinbase-lead";

export interface SnipePreset {
  id: SnipePresetId;
  /** the name of the rule: how the page finds it again */
  name: string;
  title: string;
  /** one line of plain words */
  hint: string;
  venue: RefVenue;
  leader: string;
  /** the market the rule watches (a rule watches one) */
  coin: string;
  direction: MoveDirection;
  /** the two numbers the person sets: the move, and the time it has to happen in */
  bps: number;
  windowS: number;
  scope: MakerScope | null;
  pauseS: number;
}

export const SNIPE_PRESETS: readonly SnipePreset[] = [
  {
    id: "btc-shock",
    name: "Anti-Snipe: BTC shock (Binance)",
    title: "BTC shock (Binance)",
    hint: "BTC moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 10 s",
    venue: "binance",
    leader: "BTC",
    coin: "BTC",
    direction: "either",
    bps: 15,
    windowS: 2,
    // every market, the leader's own included: a BTC shock on Binance snipes the BTC makers on Hyperliquid first
    scope: "all",
    pauseS: 10,
  },
  {
    id: "eth-shock",
    name: "Anti-Snipe: ETH shock (Binance)",
    title: "ETH shock (Binance)",
    hint: "ETH moves fast on Binance: cancel the resting makers on every market, hold the Smart Maker 10 s",
    venue: "binance",
    leader: "ETH",
    coin: "ETH",
    direction: "either",
    bps: 20,
    windowS: 2,
    scope: "all",
    pauseS: 10,
  },
  {
    id: "coinbase-lead",
    name: "Anti-Snipe: Coinbase lead (BTC)",
    title: "Coinbase lead (BTC)",
    // no cancel action: the hold pulls the Smart Maker's own quote and posts nothing new for 5 s; the person's plain resting limit orders stay on the book
    hint: "BTC moves on Coinbase first: the Smart Maker pulls its own quote and holds 5 s; your plain resting limit orders are NOT cancelled",
    venue: "coinbase",
    leader: "BTC",
    coin: "BTC",
    direction: "either",
    bps: 12,
    windowS: 1.5,
    scope: null,
    pauseS: 5,
  },
];

export const presetById = (id: SnipePresetId): SnipePreset => SNIPE_PRESETS.find((preset) => preset.id === id) ?? SNIPE_PRESETS[0];

/**
 * The actions of a preset, as the rule has them: Binance's two cancel the resting makers (`scope`, the person's plain limit orders included) and
 * hold the Smart Maker; Coinbase's (scope null) only holds it: the hold pulls the engines' own quotes and posts nothing new, and the plain resting
 * limit orders stay on the book.
 */
export function presetActions(preset: SnipePreset): RuleAction[] {
  const actions: RuleAction[] = [];
  if (preset.scope) actions.push({ kind: "cancel_makers", scope: preset.scope });
  actions.push({ kind: "pause_smart_maker", seconds: preset.pauseS });
  return actions;
}

/** Why the two numbers cannot be used, or null: the move in bps, the time in seconds (what the core takes: 100 ms to 30 s). */
export function snipeProblem(bps: string, windowS: string): string | null {
  const move = Number(bps.trim() === "" ? NaN : bps);
  if (!Number.isFinite(move) || move < MIN_MOVE_BPS || move > MAX_MOVE_BPS) return `The move is ${MIN_MOVE_BPS} to ${MAX_MOVE_BPS.toLocaleString("en-US")} bps`;
  const seconds = Number(windowS.trim() === "" ? NaN : windowS);
  if (!Number.isFinite(seconds) || Math.round(seconds * 1000) < MIN_MOVE_WINDOW_MS || Math.round(seconds * 1000) > MAX_MOVE_WINDOW_MS) return `The time is ${MIN_MOVE_WINDOW_MS / 1000} to ${MAX_MOVE_WINDOW_MS / 1000} s`;
  return null;
}

/**
 * The rule of a preset with the numbers typed; `live`: armed for a live desk. `actions`: the actions of the rule already saved, kept as they
 * are (a rule saved earlier keeps its own scope and pause when only a number or a switch changes); without them the preset's own.
 * Throws on numbers snipeProblem refuses.
 */
export function snipeRule(preset: SnipePreset, bps: number, windowS: number, options: { id?: string; enabled?: boolean; live?: boolean; actions?: RuleAction[] } = {}): Rule {
  return {
    ...(options.id ? { id: options.id } : {}),
    name: preset.name,
    enabled: options.enabled ?? true,
    coin: preset.coin,
    match: "all",
    triggers: [{ kind: "reference_move", venue: preset.venue, coin: preset.leader, bps, window_ms: Math.round(windowS * 1000), direction: preset.direction }],
    actions: options.actions ?? presetActions(preset),
    // a shock is one event: a few seconds' rest between two, and a generous hourly count
    cooldown_s: 10,
    max_fires_per_hour: 30,
    max_notional_usd: null,
    live: options.live ?? false,
  };
}

/** The rule of a preset in the book, if the person switched it on once (found by its name). A book that is not there, or has no list of rules (a push the page cannot read), has none. */
export function findSnipeRule(view: Pick<RulesView, "rules"> | null | undefined, preset: SnipePreset): RuleView | undefined {
  const list: unknown = view?.rules;
  return Array.isArray(list) ? (list as RuleView[]).find((rule) => rule?.name === preset.name) : undefined;
}

/** The two numbers a saved rule of a preset holds (the preset's own when it has none): bps, and seconds. */
export function snipeNumbers(rule: RuleView | undefined, preset: SnipePreset): { bps: number; windowS: number } {
  const trigger = rule?.triggers?.find((t) => t.kind === "reference_move");
  if (trigger?.kind !== "reference_move") return { bps: preset.bps, windowS: preset.windowS };
  return { bps: trigger.bps, windowS: trigger.window_ms / 1000 };
}

const VENUE_NAME: Record<RefVenue, string> = { binance: "Binance", coinbase: "Coinbase", bybit: "Bybit", okx: "OKX", any: "the leading venues" };

/** The place a `cancel_makers` scope reaches, in words: `leader` is the market the rule reads, `coin` the rule's own. */
export function scopeWords(scope: MakerScope, leader: string, coin: string = leader): string {
  return scope === "alts" ? `on every market but ${leader}` : scope === "all" ? "on every market" : `on ${coin} only`;
}

/**
 * What a preset is now, from its saved rule when there is one (the person may have changed the scope, the pause, the venue or the numbers in the
 * Rules tab: the words follow the rule, never the preset's own defaults), and from the preset only until it is switched on once.
 */
function presetFacts(preset: SnipePreset, rule: RuleView | undefined) {
  const trigger = rule?.triggers?.find((t) => t.kind === "reference_move");
  const move = trigger?.kind === "reference_move" ? trigger : null;
  const actions = rule ? (rule.actions ?? []) : presetActions(preset);
  const cancel = actions.find((a) => a.kind === "cancel_makers");
  const pause = actions.find((a) => a.kind === "pause_smart_maker");
  const numbers = snipeNumbers(rule, preset);
  return {
    leader: move?.coin ?? preset.leader,
    venue: move?.venue ?? preset.venue,
    coin: rule?.coin ?? preset.coin,
    bps: numbers.bps,
    windowS: numbers.windowS,
    scope: cancel?.kind === "cancel_makers" ? cancel.scope : null,
    pauseS: pause?.kind === "pause_smart_maker" ? pause.seconds : null,
  };
}

/** What a preset does, in one line of plain words, for its row. The same wording for the BTC and the ETH shock; built from the saved rule when there is one. */
export function presetHint(preset: SnipePreset, rule?: RuleView): string {
  const f = presetFacts(preset, rule);
  const lead = preset.id === "coinbase-lead" ? `${f.leader} moves on ${VENUE_NAME[f.venue]} first` : `${f.leader} moves fast on ${VENUE_NAME[f.venue]}`;
  // a hold with no cancel action says so: the person must never think the plain resting limit orders are pulled (the hold pulls the Smart Maker's own quote only)
  if (f.scope === null && f.pauseS != null) return `${lead}: the Smart Maker pulls its own quote and holds ${f.pauseS} s; your plain resting limit orders are NOT cancelled`;
  const does = [f.scope ? `cancel the resting makers ${scopeWords(f.scope, f.leader, f.coin)}` : "", f.pauseS != null ? `hold the Smart Maker ${f.pauseS} s` : ""].filter(Boolean);
  return `${lead}: ${does.length > 0 ? does.join(", ") : "no action is set (edit the rule in the Rules tab)"}`;
}

/** What a preset does, in a line, for the row's details (from its saved rule when there is one, see presetHint). */
export function presetDoes(preset: SnipePreset, rule?: RuleView): string {
  const f = presetFacts(preset, rule);
  const move = `${f.leader} moves ${f.bps} bps or more within ${f.windowS} s on ${VENUE_NAME[f.venue]}`;
  const scope = f.scope ? `cancels the resting maker orders ${scopeWords(f.scope, f.leader, f.coin)}` : "";
  const pause = f.pauseS != null ? `holds the Smart Maker for ${f.pauseS} s (up to ${MAX_PAUSE_S} s)` : "does not hold the Smart Maker";
  const keeps = !scope && f.pauseS != null ? " The Smart Maker's own quote is pulled and nothing new is posted; your plain resting limit orders are NOT cancelled." : "";
  return `${move}: ${scope ? `${scope}, then ` : ""}${pause}.${keeps} Stops, take-profits and positions are never touched; the Smart Maker goes on by itself when the time is up.`;
}
