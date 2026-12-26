// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The No-Code rule matrix: what a rule is made of (its triggers and actions as a table of fields),
// the draft the editor types into, the check of a draft against the core's limits, and how a rule
// and its live state read as chips. No DOM and no React in here, so it is tested on its own
// (tests/rules.test.mjs). The core's answer to a save is final: this is the same check made early.

import type { Fire, MakerScope, RefVenue, Rule, RuleAction, RuleStatus, RuleTrigger, RulesLimits, RulesView, RuleView } from "./types";

/** The limits of the core (`limits` of `GET /api/rules`), for a page that has not heard them yet. */
export const DEFAULT_LIMITS: RulesLimits = { rules: 32, triggers: 6, actions: 4, coins: 8 };

export const MAX_NAME_CHARS = 48;
export const MAX_ALERT_CHARS = 120;
export const MIN_NOTIONAL_USD = 10;
export const MAX_NOTIONAL_USD = 1_000_000;
export const MIN_WHALE_USD = 10_000;
export const MAX_COOLDOWN_S = 86_400;
export const MAX_FIRES_PER_HOUR = 60;
export const MAX_KEYWORDS = 8;
export const MAX_KEYWORD_CHARS = 40;
export const MIN_NEWS_WINDOW_S = 5;
export const MAX_NEWS_WINDOW_S = 600;
export const MIN_MOVE_BPS = 1;
export const MAX_MOVE_BPS = 2_000;
export const MIN_MOVE_WINDOW_MS = 100;
export const MAX_MOVE_WINDOW_MS = 30_000;
export const MIN_PAUSE_S = 1;
export const MAX_PAUSE_S = 300;

export const WHALE_INTENTS = ["open_long", "add_long", "close_long", "open_short", "add_short", "close_short", "flip", "liquidation"] as const;

export type TriggerKind = RuleTrigger["kind"];
export type ActionKind = RuleAction["kind"];

/** One typed field of a trigger or an action. */
export interface FieldSpec {
  key: string;
  label: string;
  type: "number" | "choice" | "text" | "time" | "intents";
  /** the unit shown at the end of a number field */
  suffix?: string;
  choices?: readonly { value: string; label: string }[];
  placeholder?: string;
  title?: string;
  /** a number field: the range the core accepts */
  min?: number;
  max?: number;
  /** the lower bound is itself refused (a price must be above zero) */
  above?: boolean;
  integer?: boolean;
  /** the field may stay empty */
  optional?: boolean;
}

export interface KindSpec {
  label: string;
  /** one line for the kind's picker and the editor */
  hint: string;
  fields: readonly FieldSpec[];
  /** the values a fresh trigger or action starts with, typed as the fields hold them */
  defaults: Record<string, string>;
}

const SIDE_BID_ASK: FieldSpec["choices"] = [
  { value: "bid", label: "bid" },
  { value: "ask", label: "ask" },
  { value: "any", label: "either" },
];

export const TRIGGER_SPECS: Record<TriggerKind, KindSpec> = {
  price_above: { label: "Price above", hint: "true while the mid is above the price", fields: [{ key: "px", label: "Price", type: "number", above: true, min: 0 }], defaults: { px: "" } },
  price_below: { label: "Price below", hint: "true while the mid is below the price", fields: [{ key: "px", label: "Price", type: "number", above: true, min: 0 }], defaults: { px: "" } },
  obi_above: { label: "Book balance above", hint: "+1 is all buyers, -1 all sellers (OBI: the weighted imbalance of the top levels)", fields: [{ key: "value", label: "Balance", type: "number", min: -1, max: 1, title: "OBI, -1 to +1" }], defaults: { value: "0.3" } },
  obi_below: { label: "Book balance below", hint: "+1 is all buyers, -1 all sellers (OBI: the weighted imbalance of the top levels)", fields: [{ key: "value", label: "Balance", type: "number", min: -1, max: 1, title: "OBI, -1 to +1" }], defaults: { value: "-0.3" } },
  vpin_above: { label: "One-sided flow", hint: "0 is even, 1 all one way (VPIN, the probability of informed trading); false while it has no value", fields: [{ key: "value", label: "At least", type: "number", min: 0, max: 1, title: "VPIN, 0 to 1" }], defaults: { value: "0.6" } },
  absorption: { label: "Absorption", hint: "a level took the aggressive flow and held, in the last 5 s", fields: [{ key: "side", label: "Side", type: "choice", choices: SIDE_BID_ASK }], defaults: { side: "any" } },
  whale_print: {
    label: "Whale trade",
    hint: "a trade of this market at least that large in the last 10 s (a row of X-Ray)",
    fields: [
      { key: "min_usd", label: "At least", type: "number", suffix: "USD", min: MIN_WHALE_USD },
      {
        key: "side",
        label: "Side",
        type: "choice",
        choices: [
          { value: "buy", label: "buy" },
          { value: "sell", label: "sell" },
          { value: "any", label: "either" },
        ],
      },
      { key: "intents", label: "What it did", type: "intents", optional: true, title: "none ticked: any intent" },
    ],
    defaults: { min_usd: "250000", side: "any", intents: "" },
  },
  magnet_near: {
    label: "Liquidation zone near",
    hint: "a liquidation zone that large within that distance of the mid",
    fields: [
      { key: "within_bps", label: "Within", type: "number", suffix: "bps", min: 1, max: 2500, integer: true },
      { key: "min_usd", label: "At least", type: "number", suffix: "USD", min: 0 },
      {
        key: "side",
        label: "Side",
        type: "choice",
        choices: [
          { value: "longs", label: "longs" },
          { value: "shorts", label: "shorts" },
          { value: "any", label: "either" },
        ],
      },
    ],
    defaults: { within_bps: "50", min_usd: "1000000", side: "any" },
  },
  funding_above: { label: "Funding above", hint: "Hyperliquid's funding of the market, bps per hour", fields: [{ key: "bps_per_hour", label: "Funding", type: "number", suffix: "bps/h" }], defaults: { bps_per_hour: "" } },
  funding_below: { label: "Funding below", hint: "Hyperliquid's funding of the market, bps per hour", fields: [{ key: "bps_per_hour", label: "Funding", type: "number", suffix: "bps/h" }], defaults: { bps_per_hour: "" } },
  spread_below: { label: "Spread below", hint: "true while the spread is tighter than that", fields: [{ key: "bps", label: "Spread", type: "number", suffix: "bps", min: 0, above: true }], defaults: { bps: "" } },
  pnl_above: { label: "P&L above", hint: "the position's unrealized P&L; false while flat", fields: [{ key: "usd", label: "P&L", type: "number", suffix: "USD" }], defaults: { usd: "" } },
  pnl_below: { label: "P&L below", hint: "the position's unrealized P&L; false while flat", fields: [{ key: "usd", label: "P&L", type: "number", suffix: "USD" }], defaults: { usd: "" } },
  position: {
    label: "Position is",
    hint: "the position on this market",
    fields: [
      {
        key: "state",
        label: "State",
        type: "choice",
        choices: [
          { value: "flat", label: "flat" },
          { value: "long", label: "long" },
          { value: "short", label: "short" },
        ],
      },
    ],
    defaults: { state: "flat" },
  },
  time_between: {
    label: "Time between",
    hint: "inside the window, UTC; it may wrap midnight",
    fields: [
      { key: "from", label: "From", type: "time", placeholder: "HH:MM" },
      { key: "to", label: "To", type: "time", placeholder: "HH:MM" },
    ],
    defaults: { from: "08:00", to: "16:00" },
  },
  news: {
    label: "News",
    hint: "a headline with one of the keywords in the window; one sent with its markets counts for those only (needs the read-only market feeds: Setup, Feeds & MCP)",
    fields: [
      { key: "keywords", label: "Keywords", type: "text", placeholder: "etf, sec", title: "1 to 8 words, separated by commas" },
      { key: "window_s", label: "Window", type: "number", suffix: "s", min: MIN_NEWS_WINDOW_S, max: MAX_NEWS_WINDOW_S, integer: true },
    ],
    defaults: { keywords: "", window_s: "60" },
  },
  reference_move: {
    label: "Leading market moves",
    hint: "a leading market (BTC, ETH) moved that far on a venue within that time; judged on every quote, not once a second (needs the read-only market feeds: Setup, Feeds & MCP)",
    fields: [
      {
        key: "venue",
        label: "Venue",
        type: "choice",
        choices: [
          { value: "binance", label: "Binance" },
          { value: "coinbase", label: "Coinbase" },
          { value: "bybit", label: "Bybit" },
          { value: "okx", label: "OKX" },
          { value: "any", label: "any" },
        ],
      },
      { key: "coin", label: "Leader", type: "text", placeholder: "BTC", title: "the leading market as Hyperliquid names it: BTC, ETH, kPEPE" },
      { key: "bps", label: "Moved", type: "number", suffix: "bps", min: MIN_MOVE_BPS, max: MAX_MOVE_BPS },
      { key: "window_ms", label: "Within", type: "number", suffix: "ms", min: MIN_MOVE_WINDOW_MS, max: MAX_MOVE_WINDOW_MS, integer: true },
      {
        key: "direction",
        label: "Direction",
        type: "choice",
        choices: [
          { value: "up", label: "up" },
          { value: "down", label: "down" },
          { value: "either", label: "either" },
        ],
      },
    ],
    defaults: { venue: "binance", coin: "BTC", bps: "15", window_ms: "2000", direction: "either" },
  },
};

export const TRIGGER_KINDS = Object.keys(TRIGGER_SPECS) as TriggerKind[];

export const ACTION_SPECS: Record<ActionKind, KindSpec> = {
  alert: { label: "Alert", hint: "raises an alert on the desk, with a sound", fields: [{ key: "text", label: "Text", type: "text", optional: true, placeholder: "what to say", title: `at most ${MAX_ALERT_CHARS} characters` }], defaults: { text: "" } },
  smart_maker: {
    label: "Smart Maker",
    hint: "starts a post-only Smart Maker on this market",
    fields: [
      {
        key: "side",
        label: "Side",
        type: "choice",
        choices: [
          { value: "buy", label: "buy" },
          { value: "sell", label: "sell" },
        ],
      },
      { key: "usd", label: "Size", type: "number", suffix: "USD", min: MIN_NOTIONAL_USD },
      { key: "offset_ticks", label: "Offset", type: "number", suffix: "ticks", min: -5, max: 20, integer: true, title: "ticks from the best price: 0 joins it" },
      { key: "stop_pct", label: "Stop", type: "number", suffix: "%", min: 0.1, max: 50, optional: true, title: "an exchange stop that far from the average entry; empty: none" },
      {
        key: "reduce_only",
        label: "Reduce only",
        type: "choice",
        choices: [
          { value: "no", label: "no" },
          { value: "yes", label: "yes" },
        ],
      },
    ],
    defaults: { side: "buy", usd: "100", offset_ticks: "0", stop_pct: "", reduce_only: "no" },
  },
  close_position: {
    label: "Close position",
    hint: "closes a share of the position, reduce-only",
    fields: [
      { key: "fraction", label: "Share", type: "number", min: 0.01, max: 1, title: "0.01 to 1: 0.5 closes half" },
      {
        key: "maker",
        label: "As",
        type: "choice",
        choices: [
          { value: "yes", label: "maker" },
          { value: "no", label: "market" },
        ],
      },
    ],
    defaults: { fraction: "1", maker: "yes" },
  },
  cancel_orders: { label: "Cancel orders", hint: "cancels the market's resting orders and engines", fields: [], defaults: {} },
  pause_rules: { label: "Pause all rules", hint: "the same as Pause all rules", fields: [], defaults: {} },
  cancel_makers: {
    label: "Pull limit orders",
    hint: "pulls the resting maker orders of the desk's engines and its plain limit orders; stops, take-profits and positions are not touched",
    fields: [
      {
        key: "scope",
        label: "On",
        type: "choice",
        choices: [
          { value: "alts", label: "other coins" },
          { value: "all", label: "every market" },
          { value: "market", label: "this market" },
        ],
        title: "other coins: every market but the leading one the rule reads; this market: the rule's own",
      },
    ],
    defaults: { scope: "alts" },
  },
  pause_smart_maker: {
    label: "Pause Smart Maker",
    hint: "holds the desk's passive engines for that long: quotes pulled, nothing new posted, stops and positions untouched; they go on by themselves",
    fields: [{ key: "seconds", label: "For", type: "number", suffix: "s", min: MIN_PAUSE_S, max: MAX_PAUSE_S, integer: true }],
    defaults: { seconds: "10" },
  },
};

export const ACTION_KINDS = Object.keys(ACTION_SPECS) as ActionKind[];

/** The kinds of action that send an order: a rule that has one asks for Live. */
export const ORDER_ACTIONS: readonly ActionKind[] = ["smart_maker", "close_position"];

export const placesOrders = (actions: readonly { kind: ActionKind }[]): boolean => actions.some((action) => ORDER_ACTIONS.includes(action.kind));

/** Whether the hourly cap limits anything here: the core counts what a Smart Maker sends against it, and a close only reduces, so it is not counted. */
export const countsNotional = (actions: readonly { kind: ActionKind }[]): boolean => actions.some((action) => action.kind === "smart_maker");

// drafts

/** A trigger or an action as typed: every field is the text of its input. */
export interface Draft<K extends string> {
  kind: K;
  values: Record<string, string>;
}

export interface RuleDraft {
  id?: string;
  name: string;
  enabled: boolean;
  coin: string;
  match: "all" | "any";
  triggers: Draft<TriggerKind>[];
  actions: Draft<ActionKind>[];
  cooldown: string;
  maxFires: string;
  maxNotional: string;
  live: boolean;
}

export function newTrigger(kind: TriggerKind): Draft<TriggerKind> {
  return { kind, values: { ...TRIGGER_SPECS[kind].defaults } };
}

export function newAction(kind: ActionKind): Draft<ActionKind> {
  return { kind, values: { ...ACTION_SPECS[kind].defaults } };
}

/** A new rule on `coin`: one trigger and one alert, not live, the core's default limits. */
export function newDraft(coin: string): RuleDraft {
  return {
    name: "",
    enabled: true,
    coin,
    match: "all",
    triggers: [newTrigger("price_above")],
    actions: [newAction("alert")],
    cooldown: "60",
    maxFires: "4",
    maxNotional: "",
    live: false,
  };
}

const text = (value: unknown): string => (value === undefined || value === null ? "" : String(value));

function triggerValues(trigger: RuleTrigger): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of TRIGGER_SPECS[trigger.kind].fields) {
    const raw = (trigger as unknown as Record<string, unknown>)[field.key];
    values[field.key] = Array.isArray(raw) ? raw.join(field.type === "intents" ? "," : ", ") : text(raw);
  }
  return values;
}

function actionValues(action: RuleAction): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of ACTION_SPECS[action.kind].fields) {
    const raw = (action as unknown as Record<string, unknown>)[field.key];
    values[field.key] = typeof raw === "boolean" ? (raw ? "yes" : "no") : text(raw);
  }
  return values;
}

/** The editor's draft of a rule that exists. */
export function draftOf(rule: Rule): RuleDraft {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    coin: rule.coin,
    match: rule.match,
    triggers: rule.triggers.map((trigger) => ({ kind: trigger.kind, values: triggerValues(trigger) })),
    actions: rule.actions.map((action) => ({ kind: action.kind, values: actionValues(action) })),
    cooldown: text(rule.cooldown_s),
    maxFires: text(rule.max_fires_per_hour),
    maxNotional: rule.max_notional_usd === null || rule.max_notional_usd === undefined ? "" : text(rule.max_notional_usd),
    live: rule.live,
  };
}

/** The number a field holds, or the reason it does not hold one. */
function numberOf(field: FieldSpec, raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const typed = raw.trim();
  if (typed === "") return field.optional ? { ok: true, value: null } : { ok: false, error: `${field.label}: enter a number` };
  const value = Number(typed);
  if (!Number.isFinite(value)) return { ok: false, error: `${field.label}: "${typed}" is not a number` };
  if (field.integer && !Number.isInteger(value)) return { ok: false, error: `${field.label}: a whole number` };
  if (field.min !== undefined && (field.above ? value <= field.min : value < field.min)) return { ok: false, error: `${field.label}: ${field.above ? "above" : "at least"} ${field.min}` };
  if (field.max !== undefined && value > field.max) return { ok: false, error: `${field.label}: at most ${field.max}` };
  return { ok: true, value };
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The keywords of a typed list: words separated by commas, no empty one, no repeat. */
export function parseKeywords(raw: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const part of raw.split(",")) {
    const word = part.trim();
    if (word === "" || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    words.push(word);
  }
  return words;
}

type Built<T> = { ok: true; value: T } | { ok: false; error: string };

/** The trigger a draft holds, or the first reason it cannot be sent. */
export function buildTrigger(draft: Draft<TriggerKind>, newsAllowed: boolean): Built<RuleTrigger> {
  const spec = TRIGGER_SPECS[draft.kind];
  if (draft.kind === "news" && !newsAllowed) return { ok: false, error: "the news trigger needs the read-only market feeds: turn them on in Setup, Feeds & MCP" };
  const out: Record<string, unknown> = { kind: draft.kind };
  for (const field of spec.fields) {
    const raw = draft.values[field.key] ?? "";
    if (field.type === "number") {
      const read = numberOf(field, raw);
      if (!read.ok) return { ok: false, error: read.error };
      if (read.value !== null) out[field.key] = read.value;
    } else if (field.type === "choice") {
      if (!field.choices?.some((choice) => choice.value === raw)) return { ok: false, error: `${field.label}: choose one` };
      out[field.key] = raw;
    } else if (field.type === "time") {
      if (!TIME.test(raw.trim())) return { ok: false, error: `${field.label}: a time as HH:MM, UTC` };
      out[field.key] = raw.trim();
    } else if (field.type === "intents") {
      out[field.key] = raw.split(",").filter((intent) => WHALE_INTENTS.includes(intent as (typeof WHALE_INTENTS)[number]));
    } else if (field.key === "coin") {
      const coin = raw.trim();
      if (!/^[A-Za-z0-9]{1,20}$/.test(coin)) return { ok: false, error: `${field.label}: a name like BTC, ETH or kPEPE` };
      out[field.key] = coin;
    } else if (field.key === "keywords") {
      const words = parseKeywords(raw);
      if (words.length === 0) return { ok: false, error: "Keywords: at least one word" };
      if (words.length > MAX_KEYWORDS) return { ok: false, error: `Keywords: at most ${MAX_KEYWORDS} words` };
      if (words.some((word) => Array.from(word).length > MAX_KEYWORD_CHARS)) return { ok: false, error: `Keywords: each is at most ${MAX_KEYWORD_CHARS} characters` };
      out[field.key] = words;
    }
  }
  if (draft.kind === "time_between" && out.from === out.to) return { ok: false, error: "the window needs two different times" };
  return { ok: true, value: out as unknown as RuleTrigger };
}

/** The action a draft holds, or the first reason it cannot be sent. */
export function buildAction(draft: Draft<ActionKind>): Built<RuleAction> {
  const spec = ACTION_SPECS[draft.kind];
  const out: Record<string, unknown> = { kind: draft.kind };
  for (const field of spec.fields) {
    const raw = draft.values[field.key] ?? "";
    if (field.type === "number") {
      const read = numberOf(field, raw);
      if (!read.ok) return { ok: false, error: read.error };
      if (read.value !== null) out[field.key] = read.value;
    } else if (field.type === "choice") {
      if (!field.choices?.some((choice) => choice.value === raw)) return { ok: false, error: `${field.label}: choose one` };
      out[field.key] = field.key === "reduce_only" || field.key === "maker" ? raw === "yes" : raw;
    } else {
      const typed = raw.trim();
      if (Array.from(typed).length > MAX_ALERT_CHARS) return { ok: false, error: `${field.label}: at most ${MAX_ALERT_CHARS} characters` };
      if (typed !== "") out[field.key] = typed;
    }
  }
  return { ok: true, value: out as unknown as RuleAction };
}

export interface RuleContext {
  limits: RulesLimits;
  newsAllowed: boolean;
  /** the market names the desk lists; empty while they are not loaded */
  coins: readonly string[];
  /** what X-Ray sees of the draft's market; absent while the page has not heard it: the core decides */
  prints?: PrintsSeen;
}

/** What X-Ray, which the whale and the liquidation triggers read, sees of a market. */
export interface PrintsSeen {
  on: boolean;
  /** the smallest trade it keeps, USD */
  from: number;
  /** wallets are watched: their trades are kept under `from` too */
  watched: boolean;
  /** a perpetual: X-Ray reads no spot pair */
  perp: boolean;
}

/** Why a trigger waits for what X-Ray never shows, or null. */
export function unseenBy(trigger: RuleTrigger, prints: PrintsSeen): string | null {
  if (trigger.kind !== "whale_print" && trigger.kind !== "magnet_near") return null;
  if (!prints.perp) return "X-Ray reads perpetuals only, and this market is a spot pair";
  if (trigger.kind === "whale_print" && trigger.min_usd < prints.from && !prints.watched) return `X-Ray keeps trades from ${usdShort(prints.from)}, a smaller one is never seen: ask for ${usdShort(prints.from)} or more`;
  return null;
}

/** What the whale trigger can see of its market, in a line under its fields. */
export function printsNote(prints: PrintsSeen): string {
  if (!prints.perp) return "X-Ray reads perpetuals only: choose a perpetual market.";
  const from = `KERF sees trades from ${usdShort(prints.from)} here: the smallest order X-Ray looks into, set in its panel.`;
  if (!prints.on) return `X-Ray is off: this rule never fires until it is on. ${from}`;
  return prints.watched ? `${from} Smaller ones only of the wallets you watch.` : from;
}

/** The rule a draft holds, or every reason it cannot be sent (the core's answer is final). */
export function buildRule(draft: RuleDraft, context: RuleContext): { ok: true; rule: Rule } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const name = draft.name.trim();
  if (name === "") problems.push("Name: give the rule a name");
  else if (Array.from(name).length > MAX_NAME_CHARS) problems.push(`Name: at most ${MAX_NAME_CHARS} characters`);
  if (draft.coin.trim() === "") problems.push("Market: choose the market the rule watches");
  else if (context.coins.length > 0 && !context.coins.includes(draft.coin)) problems.push(`Market: ${draft.coin} is not listed on this network`);
  if (draft.triggers.length === 0) problems.push("Triggers: add at least one");
  if (draft.triggers.length > context.limits.triggers) problems.push(`Triggers: at most ${context.limits.triggers}`);
  if (draft.actions.length === 0) problems.push("Actions: add at least one");
  if (draft.actions.length > context.limits.actions) problems.push(`Actions: at most ${context.limits.actions}`);

  const triggers: RuleTrigger[] = [];
  draft.triggers.forEach((trigger, index) => {
    const built = buildTrigger(trigger, context.newsAllowed);
    const unseen = built.ok && context.prints ? unseenBy(built.value, context.prints) : null;
    if (unseen) problems.push(`Trigger ${index + 1} (${TRIGGER_SPECS[trigger.kind].label}): ${unseen}`);
    else if (built.ok) triggers.push(built.value);
    else problems.push(`Trigger ${index + 1} (${TRIGGER_SPECS[trigger.kind].label}): ${built.error}`);
  });
  const actions: RuleAction[] = [];
  draft.actions.forEach((action, index) => {
    const built = buildAction(action);
    if (built.ok) actions.push(built.value);
    else problems.push(`Action ${index + 1} (${ACTION_SPECS[action.kind].label}): ${built.error}`);
  });

  const cooldown = Number(draft.cooldown.trim() === "" ? NaN : draft.cooldown);
  if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > MAX_COOLDOWN_S) problems.push(`Cooldown: whole seconds, 0 to ${MAX_COOLDOWN_S}`);
  const fires = Number(draft.maxFires.trim() === "" ? NaN : draft.maxFires);
  if (!Number.isInteger(fires) || fires < 1 || fires > MAX_FIRES_PER_HOUR) problems.push(`Fires an hour: whole number, 1 to ${MAX_FIRES_PER_HOUR}`);

  let notional: number | null = null;
  if (countsNotional(draft.actions)) {
    notional = Number(draft.maxNotional.trim() === "" ? NaN : draft.maxNotional);
    if (!Number.isFinite(notional) || notional < MIN_NOTIONAL_USD || notional > MAX_NOTIONAL_USD) {
      problems.push(`Most it may send in an hour: $${MIN_NOTIONAL_USD} to $${MAX_NOTIONAL_USD.toLocaleString("en-US")} (an order action needs a cap)`);
      notional = null;
    } else {
      // the core refuses a rule whose one fire already sends more than its cap
      const perFire = draft.actions.reduce((sum, action) => sum + (action.kind === "smart_maker" ? Number(action.values.usd) || 0 : 0), 0);
      if (perFire > notional) {
        problems.push(`One fire sends ${usdShort(perFire)}, more than the cap of ${usdShort(notional)} an hour`);
        notional = null;
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  const rule: Rule = {
    ...(draft.id ? { id: draft.id } : {}),
    name,
    enabled: draft.enabled,
    coin: draft.coin,
    match: draft.match,
    triggers,
    actions,
    cooldown_s: cooldown,
    max_fires_per_hour: fires,
    max_notional_usd: notional,
    live: draft.live,
  };
  return { ok: true, rule };
}

// reading a rule

const trim = (value: number, digits = 4): string => String(Number(value.toFixed(digits)));

/** A dollar amount short: 250000 is $250k, 1500000 is $1.5M. */
export function usdShort(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}$${trim(abs / 1e9, 2)}B`;
  if (abs >= 1e6) return `${sign}$${trim(abs / 1e6, 2)}M`;
  if (abs >= 1e3) return `${sign}$${trim(abs / 1e3, 2)}k`;
  return `${sign}$${trim(abs, 2)}`;
}

const sideWord = (side: string): string => (side === "any" ? "" : `${side} `);

/** The trigger as the short chip of the matrix: "VPIN >= 0.6", "Whale buy >= $250k". */
export function triggerChip(trigger: RuleTrigger): string {
  switch (trigger.kind) {
    case "price_above":
      return `Price > ${trim(trigger.px, 8)}`;
    case "price_below":
      return `Price < ${trim(trigger.px, 8)}`;
    case "obi_above":
      return `OBI > ${trim(trigger.value, 2)}`;
    case "obi_below":
      return `OBI < ${trim(trigger.value, 2)}`;
    case "vpin_above":
      return `VPIN >= ${trim(trigger.value, 2)}`;
    case "absorption":
      return trigger.side === "any" ? "Absorption" : `Absorption ${trigger.side}`;
    case "whale_print":
      return `Whale ${sideWord(trigger.side)}>= ${usdShort(trigger.min_usd)}`;
    case "magnet_near":
      return `Zone ${sideWord(trigger.side)}<= ${trim(trigger.within_bps, 0)} bps${trigger.min_usd > 0 ? ` >= ${usdShort(trigger.min_usd)}` : ""}`;
    case "funding_above":
      return `Funding > ${trim(trigger.bps_per_hour, 3)} bps/h`;
    case "funding_below":
      return `Funding < ${trim(trigger.bps_per_hour, 3)} bps/h`;
    case "spread_below":
      return `Spread < ${trim(trigger.bps, 3)} bps`;
    case "pnl_above":
      return `P&L > ${usdShort(trigger.usd)}`;
    case "pnl_below":
      return `P&L < ${usdShort(trigger.usd)}`;
    case "position":
      return `Position ${trigger.state}`;
    case "time_between":
      return `${trigger.from}-${trigger.to} UTC`;
    case "news":
      return `News: ${trigger.keywords.join(", ")}`;
    case "reference_move":
      return `${trigger.coin} ${trigger.direction === "either" ? "±" : trigger.direction === "up" ? "+" : "-"}${trim(trigger.bps, 2)} bps / ${trim(trigger.window_ms / 1000, 2)} s${trigger.venue === "any" ? "" : ` (${VENUE_NAME[trigger.venue]})`}`;
  }
}

const VENUE_NAME: Record<RefVenue, string> = { binance: "Binance", coinbase: "Coinbase", bybit: "Bybit", okx: "OKX", any: "any venue" };

/** The whole trigger in words, for a tooltip. */
export function triggerTitle(trigger: RuleTrigger): string {
  const spec = TRIGGER_SPECS[trigger.kind];
  if (trigger.kind === "whale_print" && trigger.intents.length > 0) return `${spec.label}: ${triggerChip(trigger)}, only ${trigger.intents.join(", ")}. ${spec.hint}`;
  if (trigger.kind === "news") return `${spec.label}: ${trigger.keywords.join(", ")} within ${trigger.window_s} s. ${spec.hint}`;
  if (trigger.kind === "reference_move") return `${spec.label}: ${trigger.coin} on ${VENUE_NAME[trigger.venue]} moved ${trigger.direction === "either" ? "up or down" : trigger.direction} ${trim(trigger.bps, 2)} bps or more within ${trim(trigger.window_ms / 1000, 2)} s. ${spec.hint}`;
  return `${spec.label}: ${triggerChip(trigger)}. ${spec.hint}`;
}

/** The action as a short chip: "Maker buy $500", "Close 50% maker". */
export function actionChip(action: RuleAction): string {
  switch (action.kind) {
    case "alert":
      return action.text ? `Alert: ${action.text}` : "Alert";
    case "smart_maker":
      return `Maker ${action.side} ${usdShort(action.usd)}${action.reduce_only ? " RO" : ""}`;
    case "close_position":
      return `Close ${trim(action.fraction * 100, 1)}% ${action.maker ? "maker" : "market"}`;
    case "cancel_orders":
      return "Cancel orders";
    case "pause_rules":
      return "Pause rules";
    case "cancel_makers":
      return `Cancel makers: ${SCOPE_NAME[action.scope]}`;
    case "pause_smart_maker":
      return `Pause maker ${action.seconds} s`;
  }
}

const SCOPE_NAME: Record<MakerScope, string> = { alts: "alts", all: "all markets", market: "this market" };

export function actionTitle(action: RuleAction): string {
  const spec = ACTION_SPECS[action.kind];
  if (action.kind === "smart_maker") {
    const stop = action.stop_pct != null ? `, exchange stop ${trim(action.stop_pct, 2)}% from the average entry` : "";
    return `${spec.label}: ${action.side} ${usdShort(action.usd)}, offset ${action.offset_ticks} ticks${stop}${action.reduce_only ? ", reduce-only" : ""}. ${spec.hint}`;
  }
  return `${spec.label}${action.kind === "alert" && action.text ? `: ${action.text}` : ""}. ${spec.hint}`;
}

/** The trigger as a person would say it, for the Rules page; the chip and the exact term are its tooltip (`triggerTitle`). */
export function triggerWords(trigger: RuleTrigger): string {
  const figure = (value: number, digits = 8) => value.toLocaleString("en-US", { maximumFractionDigits: digits });
  switch (trigger.kind) {
    case "price_above":
      return `Price above ${figure(trigger.px)}`;
    case "price_below":
      return `Price below ${figure(trigger.px)}`;
    case "obi_above":
      return `Book balance above ${trim(trigger.value, 2)}`;
    case "obi_below":
      return `Book balance below ${trim(trigger.value, 2)}`;
    case "vpin_above":
      return `One-sided flow, ${trim(trigger.value, 2)} or more`;
    case "absorption":
      return trigger.side === "bid" ? "Buyers absorb the selling" : trigger.side === "ask" ? "Sellers absorb the buying" : "A level absorbs the flow";
    case "whale_print":
      return `A whale ${trigger.side === "buy" ? "buys" : trigger.side === "sell" ? "sells" : "trades"} ${usdShort(trigger.min_usd)} or more`;
    case "magnet_near":
      return `Liquidations ${trigger.side === "any" ? "" : `of ${trigger.side} `}within ${trim(trigger.within_bps / 100, 2)}%${trigger.min_usd > 0 ? `, ${usdShort(trigger.min_usd)} or more` : ""}`;
    case "funding_above":
      return `Funding above ${trim(trigger.bps_per_hour, 3)} bps an hour`;
    case "funding_below":
      return `Funding below ${trim(trigger.bps_per_hour, 3)} bps an hour`;
    case "spread_below":
      return `Spread under ${trim(trigger.bps, 3)} bps`;
    case "pnl_above":
      return trigger.usd > 0 ? `My position makes ${usdShort(trigger.usd)}` : `Its P&L is above ${usdShort(trigger.usd)}`;
    case "pnl_below":
      return trigger.usd < 0 ? `My position loses ${usdShort(-trigger.usd)}` : `Its P&L is below ${usdShort(trigger.usd)}`;
    case "position":
      return trigger.state === "flat" ? "I have no position" : `I am ${trigger.state}`;
    case "time_between":
      return `${trigger.from} to ${trigger.to} UTC`;
    case "news":
      return `News says ${trigger.keywords.join(" or ")}`;
    case "reference_move":
      return `${trigger.coin} ${trigger.direction === "up" ? "rises" : trigger.direction === "down" ? "falls" : "jumps"} ${trim(trigger.bps / 100, 3)}% on ${VENUE_NAME[trigger.venue]} in ${trim(trigger.window_ms / 1000, 2)} s`;
  }
}

/** The action as a person would say it, for the Rules page. */
export function actionWords(action: RuleAction): string {
  switch (action.kind) {
    case "alert":
      return action.text ? `Tell me: ${action.text}` : "Tell me, with a sound";
    case "smart_maker":
      return `${action.side === "buy" ? "Buy" : "Sell"} ${usdShort(action.usd)} with the Smart Maker${action.reduce_only ? ", only to reduce" : ""}`;
    case "close_position":
      return `Close ${action.fraction >= 1 ? "the position" : `${trim(action.fraction * 100, 1)}% of the position`} ${action.maker ? "as maker" : "at market"}`;
    case "cancel_orders":
      return "Cancel this market's orders";
    case "pause_rules":
      return "Pause all rules";
    case "cancel_makers":
      return `Pull my limit orders on ${action.scope === "alts" ? "other coins" : action.scope === "all" ? "every market" : "this market"}`;
    case "pause_smart_maker":
      return `Hold the Smart Maker ${action.seconds} s`;
  }
}

export type Truth = "true" | "false" | "nodata";

/** The truth of one trigger as the matrix paints it. */
export function truthOf(value: boolean | null | undefined): Truth {
  return value === true ? "true" : value === false ? "false" : "nodata";
}

export const STATUS_LABEL: Record<RuleStatus, string> = { armed: "Armed", dry: "Dry", cooling: "Cooling", capped: "Capped", off: "Off", paused: "Paused", no_data: "No data", needs_feeds: "Needs feeds" };

/** The tone the status is painted in: only a rule that waits for its condition is lit. */
export function statusTone(status: RuleStatus): "lit" | "wait" | "dim" {
  return status === "armed" ? "lit" : status === "dry" || status === "cooling" || status === "capped" || status === "paused" || status === "needs_feeds" ? "wait" : "dim";
}

/** "3 / 4 fires this hour" for the matrix. */
export function firesText(rule: Pick<RuleView, "state" | "max_fires_per_hour">): string {
  return `${rule.state.fires_hour} / ${rule.max_fires_per_hour}`;
}

/** "$450 / $1,000" for the matrix; a rule without an order action has no cap. */
export function notionalText(rule: Pick<RuleView, "state" | "max_notional_usd" | "actions">): string {
  // a cap saved with a rule that only closes (before v1.3.1 the form asked for one) limits nothing
  if (!countsNotional(rule.actions)) return placesOrders(rule.actions) ? "only closes" : "no orders";
  if (rule.max_notional_usd === null || rule.max_notional_usd === undefined) return "no orders";
  return `${usdShort(rule.state.notional_hour)} / ${usdShort(rule.max_notional_usd)}`;
}

/** The cooldown as the matrix shows it. */
export function cooldownText(seconds: number): string {
  if (seconds <= 0) return "none";
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7200) return `${trim(seconds / 60, 1)} min`;
  return `${trim(seconds / 3600, 1)} h`;
}

/** What the page says about the pause. */
export function pauseNote(view: Pick<RulesView, "paused" | "paused_reason">): string {
  if (!view.paused) return "";
  return view.paused_reason ? `All rules are paused: ${view.paused_reason}` : "All rules are paused";
}

/** A fire of the log as one line of words (the tab shows it in columns; this is for a tooltip and a test). */
export function fireLine(fire: Fire): string {
  const done = fire.actions.map((action) => `${ACTION_SPECS[action.kind]?.label ?? action.kind} ${action.ok ? "ok" : "failed"}: ${action.detail}`).join("; ");
  return `${fire.name} on ${fire.coin}: ${fire.why}${done ? ` -> ${done}` : ""}`;
}

/** How many rules are armed, and how many fired (for the tab's counter). */
export function rulesCount(view: Pick<RulesView, "rules"> | null | undefined): number {
  return view?.rules.length ?? 0;
}

export const LIVE_WARNING = "Live lets this rule trade real money on a live desk: its order actions send real orders, within the cap above, whenever it fires. Off: on a live desk its order actions are skipped and an alert says what would have been sent.";

export const RULES_HELP = [
  "A rule watches one market. When its combined condition turns true (an edge, not every tick) it fires its actions.",
  "It fires only if it is enabled, rules are not paused, the cooldown has passed and the hourly count allows.",
  "Order actions also need the hourly notional cap, and on a live desk the rule's Live switch; otherwise they are skipped and an alert says what would have been sent.",
  "CANCEL ALL, FLATTEN ALL and the dead man's switch pause every rule.",
  "A rule that reads a leading market (BTC on Binance) is judged on every quote of that venue, so it reacts within milliseconds of the quote reaching the desk; it needs the read-only market feeds and never fires without them.",
].join(" ");
