// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a new order and a new protection start with, and the cap on a hotkey order: the settings of Setup's
// Risk & Execution tab, kept in the settings section `trading` with their version. The size mode and the
// risks are the Smart Maker form's; the maker defaults are what every Smart Maker is started with; the Auto-BE
// and trailing defaults are what the protector's popover opens with. Read leniently: a value that is damaged or
// out of range is the default of that field alone. No DOM and no React in here, so it is tested on its own
// (tests/trading-defaults.test.mjs).

import { useSyncExternalStore } from "react";
import { DEFAULT_PROTECT, protectConfig, type ProtectDraft, type TrailStart, type TrailUnit, type TriggerUnit } from "./protect.ts";
import { prefsStore, type Section } from "./prefsStore.ts";
import type { SizeMode } from "./plan.ts";
import { DEFAULT_TOXICITY, toxicityProblems, type ToxicityForm } from "./toxicity.ts";

export const TRADING_SECTION = "trading";
export const TRADING_VERSION = 1;

export const SIZE_MODE_VALUES: readonly SizeMode[] = ["usd", "size", "risk", "risk_pct"];
/** The offsets of the Smart Maker form: improve the best price, join it, one or two ticks behind. */
export const MAKER_OFFSETS: readonly number[] = [-1, 0, 1, 2];

export const MIN_CAP_USD = 10;
export const MAX_CAP_USD = 10_000_000;
export const REQUOTE_RANGE: [number, number] = [50, 10_000];

export interface MakerDefaults {
  /** ticks from the best bid or ask (-1 improves it, 0 joins it) */
  offset: number;
  /** the most the order follows the touch, bps, as the form's field holds it */
  max_chase: string;
  /** Strict Zero-Overfill */
  strict: boolean;
  /** the shortest time between two re-quotes, ms; empty: the engine's own pace */
  requote_ms: string;
}

/** The protector's defaults: the mode its popover opens on and the fields of both modes. */
export interface ProtectDefaults {
  mode: "auto_be" | "trail";
  trigger: string;
  trigger_unit: TriggerUnit;
  after_tp1: boolean;
  /** bps beyond the fee breakeven; empty: exactly the fee breakeven */
  offset: string;
  start: TrailStart;
  /** profit in % of the entry that starts the trail */
  activate: string;
  trail: string;
  trail_unit: TrailUnit;
  min_step: string;
}

export interface TradingDefaults {
  v: 1;
  /** how the Smart Maker form gives a size */
  sizing: SizeMode;
  usd: string;
  risk: string;
  risk_pct: string;
  /** the most a hotkey order may be worth, USD; null: no cap */
  max_notional_usd: number | null;
  maker: MakerDefaults;
  /**
   * Instant Flatten (no confirm): off, the FLATTEN ALL key (Ctrl+Shift+F) opens the confirmation like the button does; on, the key flattens
   * every position at once, for a crash. Off unless the user switched it on here. The on-screen button and the palette always ask.
   */
  instant_flatten: boolean;
  /**
   * Allow repeat clicks: off, one press is one entry (./pressGuard.ts); on, every click is an order, for a person who clicks one price many times on purpose.
   * Off unless the user switched it on here.
   */
  allow_repeat_clicks: boolean;
  /** the Toxicity Guard of the Smart Maker form: off unless the user switched it on here */
  toxicity: ToxicityForm;
  protect: ProtectDefaults;
}

export const DEFAULT_MAKER: MakerDefaults = { offset: 0, max_chase: "50", strict: false, requote_ms: "" };

export const DEFAULT_PROTECT_SETTINGS: ProtectDefaults = {
  mode: DEFAULT_PROTECT.mode,
  trigger: DEFAULT_PROTECT.trigger,
  trigger_unit: DEFAULT_PROTECT.triggerUnit,
  after_tp1: DEFAULT_PROTECT.afterTp1,
  offset: DEFAULT_PROTECT.offset,
  start: DEFAULT_PROTECT.start,
  activate: DEFAULT_PROTECT.activate,
  trail: DEFAULT_PROTECT.trail,
  trail_unit: DEFAULT_PROTECT.unit,
  min_step: DEFAULT_PROTECT.minStep,
};

/** The defaults of a desk nobody set up: the Smart Maker form as it always started, no cap, the protector as it always opened. */
export const DEFAULT_TRADING: TradingDefaults = {
  v: 1,
  sizing: "usd",
  usd: "1000",
  risk: "100",
  risk_pct: "0.5",
  max_notional_usd: null,
  maker: DEFAULT_MAKER,
  instant_flatten: false,
  allow_repeat_clicks: false,
  toxicity: DEFAULT_TOXICITY,
  protect: DEFAULT_PROTECT_SETTINGS,
};

const positiveText = (value: unknown, fallback: string): string => {
  if (typeof value !== "string" || value.trim() === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= 1_000_000_000 ? value.trim() : fallback;
};

/** The protector's fields as the popover holds them: the defaults over `DEFAULT_PROTECT`. */
export function protectDraftOf(settings: ProtectDefaults): ProtectDraft {
  return {
    ...DEFAULT_PROTECT,
    mode: settings.mode,
    trigger: settings.trigger,
    triggerUnit: settings.trigger_unit,
    afterTp1: settings.after_tp1,
    offset: settings.offset,
    start: settings.start,
    activate: settings.activate,
    trail: settings.trail,
    unit: settings.trail_unit,
    minStep: settings.min_step,
  };
}

/** The protector's fields of a section, each group kept only if the core's own ranges take it (the same check as the popover's Arm button). */
function readProtect(raw: unknown): ProtectDefaults {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return DEFAULT_PROTECT_SETTINGS;
  const own = raw as Record<string, unknown>;
  const text = (key: string, fallback: string, allowEmpty = false): string => {
    const value = own[key];
    if (typeof value !== "string" || value.length > 24) return fallback;
    return value.trim() === "" && !allowEmpty ? fallback : value.trim();
  };
  const pick = <T extends string>(key: string, values: readonly T[], fallback: T): T => (values.includes(own[key] as T) ? (own[key] as T) : fallback);
  const candidate: ProtectDefaults = {
    mode: pick("mode", ["auto_be", "trail"] as const, DEFAULT_PROTECT_SETTINGS.mode),
    trigger: text("trigger", DEFAULT_PROTECT_SETTINGS.trigger, true),
    trigger_unit: pick("trigger_unit", ["pct", "bps"] as const, DEFAULT_PROTECT_SETTINGS.trigger_unit),
    after_tp1: typeof own.after_tp1 === "boolean" ? own.after_tp1 : DEFAULT_PROTECT_SETTINGS.after_tp1,
    offset: text("offset", DEFAULT_PROTECT_SETTINGS.offset, true),
    start: pick("start", ["now", "pct", "px"] as const, DEFAULT_PROTECT_SETTINGS.start),
    activate: text("activate", DEFAULT_PROTECT_SETTINGS.activate),
    trail: text("trail", DEFAULT_PROTECT_SETTINGS.trail),
    trail_unit: pick("trail_unit", ["pct", "bps", "usd"] as const, DEFAULT_PROTECT_SETTINGS.trail_unit),
    min_step: text("min_step", DEFAULT_PROTECT_SETTINGS.min_step),
  };
  // each mode is kept only if the popover would arm it: a damaged trigger does not spoil the trail
  const autoBe = protectConfig({ ...protectDraftOf(candidate), mode: "auto_be" });
  const trail = protectConfig({ ...protectDraftOf(candidate), mode: "trail", start: candidate.start === "px" ? "pct" : candidate.start });
  const fallback = DEFAULT_PROTECT_SETTINGS;
  return {
    mode: candidate.mode,
    trigger: typeof autoBe === "string" ? fallback.trigger : candidate.trigger,
    trigger_unit: typeof autoBe === "string" ? fallback.trigger_unit : candidate.trigger_unit,
    after_tp1: typeof autoBe === "string" ? fallback.after_tp1 : candidate.after_tp1,
    offset: typeof autoBe === "string" ? fallback.offset : candidate.offset,
    // a trail that starts at a price names a price of one market: not a default
    start: candidate.start === "px" || typeof trail === "string" ? fallback.start : candidate.start,
    activate: typeof trail === "string" ? fallback.activate : candidate.activate,
    trail: typeof trail === "string" ? fallback.trail : candidate.trail,
    trail_unit: typeof trail === "string" ? fallback.trail_unit : candidate.trail_unit,
    min_step: typeof trail === "string" ? fallback.min_step : candidate.min_step,
  };
}

function readMaker(raw: unknown): MakerDefaults {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return DEFAULT_MAKER;
  const own = raw as Record<string, unknown>;
  const chase = typeof own.max_chase === "string" ? Number(own.max_chase) : NaN;
  const requote = typeof own.requote_ms === "string" ? own.requote_ms.trim() : "";
  const requoteNumber = Number(requote);
  return {
    offset: MAKER_OFFSETS.includes(own.offset as number) ? (own.offset as number) : DEFAULT_MAKER.offset,
    max_chase: typeof own.max_chase === "string" && own.max_chase.trim() !== "" && Number.isFinite(chase) && chase >= 0 && chase <= 10_000 ? own.max_chase.trim() : DEFAULT_MAKER.max_chase,
    strict: typeof own.strict === "boolean" ? own.strict : DEFAULT_MAKER.strict,
    requote_ms: requote !== "" && Number.isInteger(requoteNumber) && requoteNumber >= REQUOTE_RANGE[0] && requoteNumber <= REQUOTE_RANGE[1] ? requote : "",
  };
}

/** The guard of a section: its switch and four thresholds, all of them or the defaults when one is damaged (the form checks them as it does here). */
function readToxicity(raw: unknown): ToxicityForm {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return DEFAULT_TOXICITY;
  const own = raw as Record<string, unknown>;
  const text = (key: string) => (typeof own[key] === "string" ? (own[key] as string).trim() : "");
  const candidate: ToxicityForm = { enabled: own.enabled === true, vpinHigh: text("vpin_high"), vpinPause: text("vpin_pause"), obiAgainst: text("obi_against"), holdS: text("hold_s") };
  const problems = toxicityProblems(candidate);
  return Object.values(problems).some((problem) => problem !== null) ? DEFAULT_TOXICITY : candidate;
}

/** The guard as the section keeps it: the form's camel-case fields in the section's own names. */
export function toxicitySection(form: ToxicityForm): Record<string, unknown> {
  return { enabled: form.enabled, vpin_high: form.vpinHigh, vpin_pause: form.vpinPause, obi_against: form.obiAgainst, hold_s: form.holdS };
}

/** The section as it was saved, read leniently: a version this page does not know is the defaults, a damaged field is its default. */
export function readTrading(section: unknown): TradingDefaults {
  if (typeof section !== "object" || section === null || (section as Section).v !== TRADING_VERSION) return DEFAULT_TRADING;
  const own = section as Section;
  const cap = own.max_notional_usd;
  const pct = typeof own.risk_pct === "string" ? Number(own.risk_pct) : NaN;
  return {
    v: 1,
    sizing: SIZE_MODE_VALUES.includes(own.sizing as SizeMode) ? (own.sizing as SizeMode) : DEFAULT_TRADING.sizing,
    usd: positiveText(own.usd, DEFAULT_TRADING.usd),
    risk: positiveText(own.risk, DEFAULT_TRADING.risk),
    risk_pct: typeof own.risk_pct === "string" && pct > 0 && pct <= 100 ? own.risk_pct.trim() : DEFAULT_TRADING.risk_pct,
    max_notional_usd: typeof cap === "number" && Number.isFinite(cap) && cap >= MIN_CAP_USD && cap <= MAX_CAP_USD ? cap : null,
    maker: readMaker(own.maker),
    // only a real true turns it on: a damaged value is the safe default (the confirmation)
    instant_flatten: own.instant_flatten === true,
    allow_repeat_clicks: own.allow_repeat_clicks === true,
    toxicity: readToxicity(own.toxicity),
    protect: readProtect(own.protect),
  };
}

/** What the form's size field holds for a setting that is typed: the problem with it in words, or null. */
export function capText(text: string): { value: number | null; problem: string | null } {
  if (text.trim() === "") return { value: null, problem: null };
  const value = Number(text);
  if (!Number.isFinite(value) || value < MIN_CAP_USD || value > MAX_CAP_USD) return { value: null, problem: `$${MIN_CAP_USD} to $${MAX_CAP_USD.toLocaleString("en-US")}, or empty for no cap` };
  return { value, problem: null };
}

// ---- the page's settings ----

let cached: { version: number; value: TradingDefaults } | null = null;

/** The defaults now: stable between changes of the settings, so a hook can use them as a snapshot. */
export function currentTrading(): TradingDefaults {
  const version = prefsStore.version();
  if (!cached || cached.version !== version) cached = { version, value: readTrading(prefsStore.get(TRADING_SECTION)) };
  return cached.value;
}

/** Saves the defaults with a change on top; the problem the core would refuse it with, or null. */
export function saveTrading(change: Partial<Omit<TradingDefaults, "v">>): string | null {
  const next = { ...currentTrading(), ...change, v: TRADING_VERSION };
  return prefsStore.save(TRADING_SECTION, { ...next, toxicity: toxicitySection(next.toxicity) });
}

let started = false;

/**
 * Puts the saved defaults on the Smart Maker form once, as soon as the settings have been read: the form of a new
 * page starts with them. `apply` sets the form (the store's `setMakerForm`). Called once from the page's keyboard hook,
 * which every window of the desk has.
 */
export function startTradingDefaults(apply: (defaults: TradingDefaults) => void): void {
  if (started) return;
  started = true;
  let done = false;
  const check = () => {
    if (done || !prefsStore.ready()) return;
    done = true;
    off();
    apply(currentTrading());
  };
  const off = prefsStore.subscribe(check);
  check();
}

/** The form fields the defaults give the Smart Maker form. */
export function makerFormPatch(defaults: TradingDefaults): { sizing: SizeMode; usd: string; risk: string; riskPct: string; offset: number; maxChase: string; strict: boolean; requoteMs: string; toxicity: ToxicityForm } {
  return {
    sizing: defaults.sizing,
    usd: defaults.usd,
    risk: defaults.risk,
    riskPct: defaults.risk_pct,
    offset: defaults.maker.offset,
    maxChase: defaults.maker.max_chase,
    strict: defaults.maker.strict,
    requoteMs: defaults.maker.requote_ms,
    toxicity: { ...defaults.toxicity },
  };
}

/** The defaults, for a component: it renders again when they change here or in another window. */
export function useTrading(): TradingDefaults {
  return useSyncExternalStore(prefsStore.subscribe, currentTrading);
}

// ---- a default that fits the account ----

/** The size the ticket starts with on an account the factory size does not fit: at least this much, over Hyperliquid's $10 minimum with room for a lot. */
export const SAFE_SIZE_MIN_USD = 12;

/**
 * The size the ticket's Notional $ field should hold instead of the factory default, or null when the field is to be left alone. Only the untouched
 * factory default (`DEFAULT_TRADING.usd`) is ever replaced, and only when the account's equity and leverage are known and the default is more than the
 * account can open (equity x leverage). The safe size is the larger of $12 and 1 % of what the account can open, in whole dollars, and never more
 * than what is free (free margin x leverage; the equity when the free margin is not read).
 */
export function fitDefaultSize(input: { usd: string; equity: number | null; free: number | null; leverage: number | null }): number | null {
  if (input.usd !== DEFAULT_TRADING.usd) return null;
  const { equity, leverage } = input;
  if (equity === null || !(equity > 0) || leverage === null || !(leverage >= 1)) return null;
  if (Number(DEFAULT_TRADING.usd) <= equity * leverage) return null;
  const safe = Math.max(SAFE_SIZE_MIN_USD, Math.round(0.01 * equity * leverage));
  const room = Math.floor((input.free !== null && input.free >= 0 ? input.free : equity) * leverage);
  const size = Math.min(safe, room);
  return size >= 1 ? size : null;
}

/** The one line the ticket says the first time it replaced the factory size: "size set to $12: the $1,000 default exceeds this account ($13.11)". */
export function sizeFitNote(size: number, equity: number): string {
  const money = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  return `size set to ${money(size)}: the ${money(Number(DEFAULT_TRADING.usd))} default exceeds this account ($${equity.toFixed(2)})`;
}

/**
 * What the ticket knows of its size field's own history, for the page's lifetime: the value it last put there itself (`applied`), whether anything
 * else has changed the field since (`touched`: a person typed, Setup's saved size came, a button sized it) and the note it said. A field that was touched
 * is never adapted, whatever it holds.
 */
const sizeFit: { applied: string | null; touched: boolean; note: string } = { applied: null, touched: false, note: "" };

/** Tells the tracker the size field now holds `value` (call it on every change of the field, and once when the ticket opens). */
export function noteSizeField(value: string): void {
  if (value !== (sizeFit.applied ?? DEFAULT_TRADING.usd)) sizeFit.touched = true;
}

/** Whether the ticket may still replace the size field: nothing but the factory default has ever been in it. */
export function sizeFieldUntouched(): boolean {
  return !sizeFit.touched;
}

/** The ticket put `size` in the field itself, and says why in `note`. */
export function recordSizeFit(size: number, note: string): void {
  sizeFit.applied = String(size);
  sizeFit.note = note;
}

/** The note about the size the ticket chose, while the field still holds it; empty once the person has changed it. */
export function sizeFitNoteFor(value: string): string {
  return sizeFit.applied !== null && value === sizeFit.applied && !sizeFit.touched ? sizeFit.note : "";
}

/** Forgets what the ticket knows of its size field: the sizes start anew on another desk (store.ts), and in the tests. */
export function resetSizeFit(): void {
  sizeFit.applied = null;
  sizeFit.touched = false;
  sizeFit.note = "";
}
