// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Tilt Guard on the page: the settings as a form (which limits are on, what the core would refuse and in
// which words), the countdown of a lock, the chips of the top bar, the words of an order button that is
// locked, the head-room indicator of the bar, and the plain version of how the guard works. The guard itself is the desk's
// (crates/hl-engines/src/tilt.rs, crates/kerf/src/core_tilt.rs); the sandbox has a port of it
// (src/demo/tilt.ts). No DOM and no React in here, so it is tested on its own (tests/tilt.test.mjs).

import { fmtSignedUsd, fmtSizeUsd, fmtUsd } from "./format.ts";
import type { FlattenRun, TiltConfig, TiltLock, TiltMode, TiltView } from "./types";

// the ranges the core checks (hl_engines::tilt::TiltConfig::checked)

export const MIN_LOSS_USD = 1;
export const MAX_LOSS_USD = 10_000_000;
export const MIN_LOSS_PCT = 0.1;
export const MAX_LOSS_PCT = 100;
export const MIN_STREAK = 1;
export const MAX_STREAK = 50;
export const MIN_MULTIPLIER = 1;
export const MAX_MULTIPLIER = 20;
export const MIN_MINUTES = 1;
export const MAX_MINUTES = 1_440;
export const MIN_TRADES = 1;
export const MAX_TRADES = 1_000;

/** The settings of a desk that never set the guard: it is off. */
export const DEFAULT_TILT_CONFIG: TiltConfig = {
  mode: "off",
  daily_max_loss_usd: null,
  daily_max_loss_pct: null,
  max_consecutive_losses: null,
  revenge_multiplier: null,
  revenge_window_min: 30,
  cooldown_min: 30,
  day_start_utc_hour: 0,
  max_trades_day: null,
  close_at_utc_min: null,
  close_positions: true,
};

/** What a limit starts with when its switch is turned on. */
export const LIMIT_STARTS = { usd: "50", pct: "2", streak: "3", multiplier: "2", trades: "10", close: "21:00" } as const;

/** The limits one press turns on: the day's loss, a pause after three losses in a row, and no larger size after a loss. */
export function withPreset(draft: TiltDraft): TiltDraft {
  return {
    ...draft,
    mode: draft.mode === "off" ? "soft" : draft.mode,
    pctOn: true,
    pct: LIMIT_STARTS.pct,
    streakOn: true,
    streak: LIMIT_STARTS.streak,
    cooldownMin: "30",
    multOn: true,
    mult: "1",
    windowMin: "30",
  };
}

/** "21:30" as the minute of the day; null when it is not a time. */
export function minuteOf(text: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(text);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** The minute of the day as a clock: 1290 is "21:30". */
export function minuteText(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

export const TILT_MODES: readonly { id: TiltMode; label: string; line: string }[] = [
  { id: "off", label: "Off", line: "No limit is checked." },
  { id: "soft", label: "Soft", line: "Warns, and shows what a hard guard would do. Nothing is refused." },
  { id: "hard", label: "Hard", line: "Refuses new entries while a limit is reached. A lock cannot be lifted from the desk." },
];

export const isTiltMode = (value: unknown): value is TiltMode => value === "off" || value === "soft" || value === "hard";

/** How the guard works, in a few plain sentences (the help of its block in Setup). */
export const TILT_HELP: readonly string[] = [
  "The guard follows your account's fills. A trade is one market's position from flat back to flat; its result is the realized P&L minus the fees.",
  "Daily Max Loss ($ and / or % of the account value at the day's start, whichever is smaller): when the day is down that much, new entries are locked until the trading day ends. The day starts at the hour you choose (UTC).",
  "Max Consecutive Losses: that many losing trades in a row lock new entries for the Cooldown. Afterwards the count starts over.",
  "Revenge Size Multiplier Guard: for the window after a losing trade, an entry larger than the multiplier times the size of the trade that lost is refused. It is not a lock: smaller entries pass.",
  "Max Trades a Day: the last allowed trade locks new entries when it opens, until the trading day ends. It can be closed, not added to.",
  "Closing Time (UTC): at that minute a Hard guard presses FLATTEN ALL, or CANCEL ALL when positions are to stay (their stops stay too), and locks new entries until the trading day ends. A desk that was not running at that minute closes nothing later, it only keeps new entries out.",
  "Soft only warns and shows what a hard guard would do; Hard refuses. Closing a position (any way), a reduce-only order, an order against the position within its size, a sell of spot tokens, stops, take-profits, CANCEL ALL and FLATTEN ALL are never refused. The guard is off by default.",
];

/** Said before Hard is turned on. */
export const HARD_WARNING = "A hard lock cannot be lifted from the desk until it ends.";

// the countdown

/** `90_000` is "1:30", `3_725_000` is "1:02:05": a part of a second counts as a second, and never a negative time. */
export function clock(ms: number): string {
  const total = Math.ceil(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

/** Time left until `untilMs` by the clock `now`: zero once it has passed. */
export function leftMs(untilMs: number | null | undefined, now: number): number {
  return untilMs == null || !Number.isFinite(untilMs) ? 0 : Math.max(0, untilMs - now);
}

/**
 * The difference between the core's clock and this page's, from one push of the state. The countdown
 * runs on this page's clock plus that difference, so it moves every second without a push and a clock
 * that is a little off does not move it.
 */
export function clockSkew(coreNow: number | null | undefined, localNow: number): number {
  return coreNow != null && Number.isFinite(coreNow) ? coreNow - localNow : 0;
}

/** "5 h 12 m", "12 m", "40 s": what is left of the trading day. */
export function dayEnds(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours} h ${minutes} m`;
  if (minutes > 0) return `${minutes} m`;
  return `${total} s`;
}

/** The hour the day starts, as the clock on the wall: "05:00 local" (a wrap past midnight says so). */
export function hourInLocal(hour: number, offsetMin: number): string {
  const minutes = hour * 60 + offsetMin;
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  const two = (n: number) => String(n).padStart(2, "0");
  const day = minutes >= 1440 ? " the next day" : minutes < 0 ? " the day before" : "";
  return `${two(Math.floor(wrapped / 60))}:${two(wrapped % 60)} local${day}`;
}

// what is on screen from the view

/** The lock that is running now, if any (a lock whose time has passed is over, whatever the last push said). */
export function runningLock(tilt: TiltView | null | undefined, now: number): TiltLock | null {
  const lock = tilt?.lock ?? null;
  return tilt && tilt.mode !== "off" && lock && lock.until_ms > now ? lock : null;
}

/** The words of a refusal of a locked entry, as the core says them. */
export function lockedWords(lock: Pick<TiltLock, "reason" | "until_ms">, now: number): string {
  return `Tilt Guard: new entries are locked for ${clock(leftMs(lock.until_ms, now))} more (${lock.reason}). Closing positions, reduce-only orders and FLATTEN ALL stay available`;
}

/** An order button while a hard lock runs: what it says and why it is off. */
export interface EntryLock {
  label: string;
  reason: string;
}

/** Whether new entries are locked now (a hard lock): the label of a locked submit button and its tooltip. Null while they are not. */
export function entryLock(tilt: TiltView | null | undefined, now: number): EntryLock | null {
  const lock = runningLock(tilt, now);
  if (!lock || !lock.enforced) return null;
  return { label: `Locked ${clock(leftMs(lock.until_ms, now))}`, reason: lockedWords(lock, now) };
}

/**
 * Whether an order only takes exposure off, so the guard never asks about it (the core's `tilt_reduces`): a reduce-only
 * order, a sell of spot tokens, or a perp order against the position and no larger than it. A form that does not know the
 * size treats an order against the position as one that reduces: the core is the one that refuses, with its words.
 */
export function reducesPosition(order: { reduceOnly?: boolean; spot?: boolean; isBuy: boolean; position: number; size?: number | null }): boolean {
  if (order.reduceOnly) return true;
  if (order.spot) return !order.isBuy;
  if (!Number.isFinite(order.position) || order.position === 0 || order.position > 0 === order.isBuy) return false;
  return order.size == null || !(order.size > 0) || order.size <= Math.abs(order.position) * (1 + 1e-9);
}

/** The page has lost the local engine (its process is gone, or hangs): its prices are frozen, and an order from here would go nowhere or, late, on them. */
export const LINK_LOCK: EntryLock = { label: "No connection to the KERF engine", reason: "No connection to the KERF engine: the prices on this page are frozen. Orders open again when it answers." };

/**
 * While FLATTEN ALL runs (`state.flatten.running`): it looks at the account again for some five seconds after the press and closes what it finds, so the
 * desk takes no new entry (the core's `flatten_holds_entries`). `now` is the core's clock: the seconds count down between two pushes.
 */
export function flattenLock(running: Pick<FlattenRun, "reason" | "started_ms" | "running_ms" | "left_ms"> | null | undefined, now: number): EntryLock | null {
  if (!running) return null;
  const left = typeof running.left_ms === "number" ? running.started_ms + running.running_ms + running.left_ms - now : null;
  const label = `${running.reason} is still sweeping${left === null ? "" : `, ${Math.max(1, Math.ceil(left / 1000))} s`}`;
  return { label, reason: `${label}: it would close what you open now. Closes and cancels go at once.` };
}

export interface TiltChip {
  kind: "lock" | "soft";
  /** the chip in full */
  text: string;
  /** the chip on a crowded bar */
  short: string;
  tone: "ask" | "amber";
  title: string;
}

/**
 * The chip of the top bar while a lock runs: with its countdown, red when the guard enforces it, amber in soft mode. Nothing
 * otherwise: the rest of the time the bar shows the head-room before a lock (`tiltRoom`).
 */
export function tiltChip(tilt: TiltView | null | undefined, now: number): TiltChip | null {
  if (!tilt || tilt.mode === "off") return null;
  const lock = runningLock(tilt, now);
  if (!lock) return null;
  const time = clock(leftMs(lock.until_ms, now));
  if (lock.enforced) {
    return {
      kind: "lock",
      text: `Tilt lock ${time}`,
      short: `Lock ${time}`,
      tone: "ask",
      title: `Tilt Guard: ${lock.reason}.\nNew entries are locked for ${time} more. Closing stays available: closing a position, reduce-only orders, stops, CANCEL ALL and FLATTEN ALL are never refused.\nA hard lock cannot be lifted from the desk.`,
    };
  }
  return {
    kind: "soft",
    text: `TILT (soft) ${time}`,
    short: `Soft ${time}`,
    tone: "amber",
    title: `Tilt Guard (soft): ${lock.reason}.\nA hard guard would lock new entries for ${time} more. Nothing is refused in soft mode, and closing stays available.`,
  };
}

// the head-room indicator of the top bar

/** From this share of a limit used the indicator is amber, and from the second the ask colour. */
export const ROOM_AMBER = 0.6;
export const ROOM_ASK = 0.85;

export type RoomTone = "calm" | "amber" | "ask";

/** How loud a share of a limit is: quiet under 60 %, amber from 60 %, the ask colour from 85 %. A share that is not known is quiet. */
export function roomTone(used: number | null): RoomTone {
  if (used === null || !(used >= ROOM_AMBER)) return "calm";
  return used >= ROOM_ASK ? "ask" : "amber";
}

const TONE_RANK: Record<RoomTone, number> = { calm: 0, amber: 1, ask: 2 };

/** One thing the indicator measures: the day's loss against its limit, the losing streak against its limit, or the size cap while it holds. */
export interface RoomPart {
  kind: "day" | "streak" | "trades" | "cap";
  /** in full: "DAY -$12 / -$50", "L 2/3", "CAP $400" */
  text: string;
  /** on a crowded bar: "-12/-50", "2/3", "cap" */
  short: string;
  /** the share of the limit that is used, 0 to 1; null when there is no such share (the cap) or it is not known yet */
  used: number | null;
  tone: RoomTone;
}

export interface TiltRoom {
  mode: "soft" | "hard";
  /** the limits that are switched on and have something to count; empty when none has */
  parts: RoomPart[];
  /** the loudest of the parts */
  tone: RoomTone;
  /** the whole in words, and on a crowded bar */
  text: string;
  short: string;
  title: string;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** A dollar amount of the bar: cents under $10 (a $4.20 loss never reads "$4"), whole dollars from there. */
function barUsd(value: number): string {
  const abs = Math.abs(value);
  return fmtUsd(abs, abs < 9.995 ? 2 : 0);
}

/** The day's result as the bar writes it: "-$12", "+$8", "$0". */
function barPnl(net: number): string {
  return Math.abs(net) < 0.005 ? "$0" : `${net < 0 ? "-" : "+"}${barUsd(net)}`;
}

/** The day's line of the title: how far the day is from its limit. */
function dayLine(tilt: TiltView, limit: number | null, now: number): string {
  const { day, config } = tilt;
  const would = tilt.mode === "soft" ? "a hard guard would lock new entries" : "new entries lock";
  const ends = `the day ends in ${dayEnds(day.ends_ms - now)}`;
  const pct = config.daily_max_loss_pct;
  if (limit === null) return `Day: ${fmtSignedUsd(day.net_usd)} against a daily limit of ${pct}% of the account value (not known yet); ${ends}.`;
  const used = Math.round(clamp01(Math.max(0, -day.net_usd) / limit) * 100);
  const of = pct !== null && day.start_equity !== null ? ` (${pct}% of the ${fmtUsd(day.start_equity)} the account held at the day's start)` : "";
  return `Day: ${fmtSignedUsd(day.net_usd)} against a -${fmtUsd(limit)} limit${of}, ${used}% used; ${would} when the day is down ${fmtUsd(limit)}; ${ends}.`;
}

/** The streak's line of the title: how many losing trades are left before the lock. */
function streakLine(tilt: TiltView, max: number): string {
  const losses = tilt.streak.losses;
  const left = max - losses;
  const lock = `${tilt.mode === "soft" ? "a hard guard would lock" : "it locks"} new entries for ${tilt.config.cooldown_min} min`;
  const more = left <= 0 ? "at the limit" : left === 1 ? "one more losing trade" : `${left} more losing trades`;
  return `Losing streak: ${losses} of ${max}; ${more}${left <= 0 ? ": " : " and "}${lock}.`;
}

/**
 * What the top bar shows while the guard is on and no lock runs: the head-room before one. The day's result against the daily
 * limit (the smaller of the dollar limit and the percent of the account's value, as the core works it out) and the losing
 * streak against its limit, only the limits that are switched on, and the size cap while it holds. Quiet under 60 % of a
 * limit, amber from 60 %, the ask colour from 85 %. Null when the guard is off, and while a lock runs (its chip says so).
 */
export function tiltRoom(tilt: TiltView | null | undefined, now: number): TiltRoom | null {
  if (!tilt || (tilt.mode !== "soft" && tilt.mode !== "hard")) return null;
  if (runningLock(tilt, now)) return null;
  const mode = tilt.mode;
  const { day, streak, config, revenge } = tilt;
  const parts: RoomPart[] = [];
  const lines: string[] = [];

  const limit = day.limit_usd ?? config.daily_max_loss_usd;
  if (limit !== null || config.daily_max_loss_pct !== null) {
    const used = limit !== null && limit > 0 ? clamp01(Math.max(0, -day.net_usd) / limit) : null;
    const against = limit !== null ? `-${barUsd(limit)}` : `-${config.daily_max_loss_pct}%`;
    parts.push({
      kind: "day",
      text: `Day ${barPnl(day.net_usd)} / ${against}`,
      short: `${barPnl(day.net_usd).replace("$", "")}/${against.replace("$", "")}`,
      used,
      tone: roomTone(used),
    });
    lines.push(dayLine(tilt, limit, now));
  }
  const max = streak.max ?? config.max_consecutive_losses;
  if (max !== null) {
    const used = max > 0 ? clamp01(streak.losses / max) : null;
    parts.push({ kind: "streak", text: `L ${streak.losses}/${max}`, short: `${streak.losses}/${max}`, used, tone: roomTone(used) });
    lines.push(streakLine(tilt, max));
  }
  const most = config.max_trades_day;
  if (most !== null) {
    const opened = day.opened ?? 0;
    const used = clamp01(opened / most);
    parts.push({ kind: "trades", text: `T ${opened}/${most}`, short: `T${opened}/${most}`, used, tone: roomTone(used) });
    lines.push(`Trades opened today: ${opened} of ${most}.`);
  }
  if (day.closes_ms != null && day.closes_ms > now) lines.push(`Closing time: ${minuteText(config.close_at_utc_min ?? 0)} UTC, in ${dayEnds(day.closes_ms - now)}.`);
  if (revenge.active && revenge.max_entry_usd !== null && leftMs(revenge.until_ms, now) > 0) {
    const time = clock(leftMs(revenge.until_ms, now));
    const cap = fmtSizeUsd(revenge.max_entry_usd);
    parts.push({ kind: "cap", text: `Cap ${cap}`, short: "cap", used: null, tone: "amber" });
    lines.push(`Size limit: after the losing ${revenge.base_usd !== null ? `${fmtSizeUsd(revenge.base_usd)} trade` : "trade"}${revenge.coin ? ` on ${revenge.coin}` : ""} an entry may be at most ${cap} for ${time} more${mode === "soft" ? " (soft: it only warns)" : ""}. Smaller entries pass.`);
  }

  const head = `Tilt Guard (${mode}): the head-room before a lock.${mode === "soft" ? " Soft only warns: nothing is refused." : ""}`;
  if (parts.length === 0) {
    // the guard is on and has nothing to count: a size limit that waits for a loss, or no limit at all
    if (config.close_at_utc_min !== null) {
      return { mode, parts, tone: "calm", text: `TILT · closes ${minuteText(config.close_at_utc_min)} UTC`, short: "TILT · time", title: [head, ...lines, "Click to open its settings."].join("\n") };
    }
    const sizeOnly = config.revenge_multiplier !== null;
    const why = sizeOnly
      ? `Only the size limit after a loss is on (${config.revenge_multiplier}x the size of the trade that lost, for ${config.revenge_window_min} min): there is no daily or streak limit to count.`
      : "No limit is switched on, so the guard checks nothing yet.";
    return { mode, parts, tone: sizeOnly ? "calm" : "amber", text: sizeOnly ? "TILT · size limit only" : "TILT · no limits", short: sizeOnly ? "TILT · size" : "TILT · none", title: `${head}\n${why}\nClick to open its settings.` };
  }
  const tone = parts.reduce<RoomTone>((worst, part) => (TONE_RANK[part.tone] > TONE_RANK[worst] ? part.tone : worst), "calm");
  return { mode, parts, tone, text: parts.map((part) => part.text).join(" · "), short: parts.map((part) => part.short).join(" · "), title: [head, ...lines, "Click to open its settings."].join("\n") };
}

/** "Today -$12.40 of -$50.00 limit · 2 losses in a row of 3 · day ends in 5 h 12 m": the live line under the settings. */
export function tiltSummary(tilt: TiltView | null | undefined, now: number): string {
  if (!tilt) return "Waiting for the desk…";
  const day = tilt.day;
  const parts: string[] = [];
  parts.push(day.limit_usd != null ? `Today ${fmtSignedUsd(day.net_usd)} of -${fmtUsd(day.limit_usd)} limit` : `Today ${fmtSignedUsd(day.net_usd)} (no daily limit)`);
  const losses = tilt.streak.losses;
  parts.push(`${losses} loss${losses === 1 ? "" : "es"} in a row${tilt.streak.max != null ? ` of ${tilt.streak.max}` : ""}`);
  parts.push(`day ends in ${dayEnds(day.ends_ms - now)}`);
  return parts.join(" · ");
}

/** The size limit after a loss, as a line of the block: null while it does not hold. */
export function revengeLine(tilt: TiltView | null | undefined, now: number): string | null {
  const revenge = tilt?.revenge;
  if (!tilt || tilt.mode === "off" || !revenge?.active || revenge.max_entry_usd == null || leftMs(revenge.until_ms, now) <= 0) return null;
  return `Size limit: an entry over ${fmtSizeUsd(revenge.max_entry_usd)} is held back for ${clock(leftMs(revenge.until_ms, now))}${revenge.base_usd != null ? ` (${tilt.config.revenge_multiplier ?? "?"}x the ${fmtSizeUsd(revenge.base_usd)} trade${revenge.coin ? ` on ${revenge.coin}` : ""} that lost)` : ""}.`;
}

/** What the guard has held back since the lock began, or null. */
export function blockedLine(tilt: TiltView | null | undefined): string | null {
  if (!tilt || tilt.blocked <= 0) return null;
  return `${tilt.blocked} entr${tilt.blocked === 1 ? "y" : "ies"} held back${tilt.last_block ? `: ${tilt.last_block}` : ""}`;
}

// the settings form

export interface TiltDraft {
  mode: TiltMode;
  usdOn: boolean;
  usd: string;
  pctOn: boolean;
  pct: string;
  streakOn: boolean;
  streak: string;
  multOn: boolean;
  mult: string;
  windowMin: string;
  cooldownMin: string;
  hour: string;
  tradesOn: boolean;
  trades: string;
  closeOn: boolean;
  close: string;
  closePositions: boolean;
}

const text = (value: number | null, start: string): string => (value === null ? start : String(value));

/** The form for the settings the desk has: a limit that is `null` is off, and shows what it starts with. */
export function draftOf(config: TiltConfig): TiltDraft {
  return {
    mode: config.mode,
    usdOn: config.daily_max_loss_usd !== null,
    usd: text(config.daily_max_loss_usd, LIMIT_STARTS.usd),
    pctOn: config.daily_max_loss_pct !== null,
    pct: text(config.daily_max_loss_pct, LIMIT_STARTS.pct),
    streakOn: config.max_consecutive_losses !== null,
    streak: text(config.max_consecutive_losses, LIMIT_STARTS.streak),
    multOn: config.revenge_multiplier !== null,
    mult: text(config.revenge_multiplier, LIMIT_STARTS.multiplier),
    windowMin: String(config.revenge_window_min),
    cooldownMin: String(config.cooldown_min),
    hour: String(config.day_start_utc_hour),
    tradesOn: config.max_trades_day != null,
    trades: text(config.max_trades_day ?? null, LIMIT_STARTS.trades),
    closeOn: config.close_at_utc_min != null,
    close: config.close_at_utc_min != null ? minuteText(config.close_at_utc_min) : LIMIT_STARTS.close,
    closePositions: config.close_positions !== false,
  };
}

/** A field's number: `NaN` when it is empty or not a number. */
function numberOf(value: string): number {
  return value.trim() === "" ? NaN : Number(value);
}

const whole = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;

type DraftField = "usd" | "pct" | "streak" | "mult" | "windowMin" | "cooldownMin" | "hour" | "trades" | "close";

/** Why each field of the form would be refused, in the core's words; a field that is fine has no entry. */
export function draftProblems(draft: TiltDraft): Partial<Record<DraftField, string>> {
  const problems: Partial<Record<DraftField, string>> = {};
  if (draft.usdOn) {
    const usd = numberOf(draft.usd);
    if (!(Number.isFinite(usd) && usd >= MIN_LOSS_USD && usd <= MAX_LOSS_USD)) problems.usd = `the daily loss limit is between $${MIN_LOSS_USD} and $${MAX_LOSS_USD}`;
  }
  if (draft.pctOn) {
    const pct = numberOf(draft.pct);
    if (!(Number.isFinite(pct) && pct >= MIN_LOSS_PCT && pct <= MAX_LOSS_PCT)) problems.pct = `the daily loss limit in percent is between ${MIN_LOSS_PCT} and ${MAX_LOSS_PCT}`;
  }
  if (draft.streakOn && !whole(numberOf(draft.streak), MIN_STREAK, MAX_STREAK)) problems.streak = `the losing streak limit is between ${MIN_STREAK} and ${MAX_STREAK} trades`;
  if (draft.multOn) {
    const multiplier = numberOf(draft.mult);
    if (!(Number.isFinite(multiplier) && multiplier >= MIN_MULTIPLIER && multiplier <= MAX_MULTIPLIER)) problems.mult = `the size multiplier after a loss is between ${MIN_MULTIPLIER} and ${MAX_MULTIPLIER}`;
  }
  if (!whole(numberOf(draft.windowMin), MIN_MINUTES, MAX_MINUTES)) problems.windowMin = `the size limit after a loss holds for ${MIN_MINUTES} to ${MAX_MINUTES} minutes`;
  if (!whole(numberOf(draft.cooldownMin), MIN_MINUTES, MAX_MINUTES)) problems.cooldownMin = `the cooldown is between ${MIN_MINUTES} and ${MAX_MINUTES} minutes`;
  if (!whole(numberOf(draft.hour), 0, 23)) problems.hour = "the day starts at an hour between 0 and 23 (UTC)";
  if (draft.tradesOn && !whole(numberOf(draft.trades), MIN_TRADES, MAX_TRADES)) problems.trades = `the limit of trades a day is between ${MIN_TRADES} and ${MAX_TRADES}`;
  if (draft.closeOn) {
    const minute = minuteOf(draft.close);
    if (minute === null) problems.close = "the closing time is between 00:00 and 23:59 (UTC)";
    else if (minute === numberOf(draft.hour) * 60) problems.close = "the closing time is the moment the day starts: choose another";
  }
  return problems;
}

/** The first problem of the form, or null. */
export function draftProblem(draft: TiltDraft): string | null {
  return Object.values(draftProblems(draft))[0] ?? null;
}

/** The settings the form holds, or null while a field is not one the core takes. */
export function configOf(draft: TiltDraft): TiltConfig | null {
  if (draftProblem(draft) !== null) return null;
  return {
    mode: draft.mode,
    daily_max_loss_usd: draft.usdOn ? numberOf(draft.usd) : null,
    daily_max_loss_pct: draft.pctOn ? numberOf(draft.pct) : null,
    max_consecutive_losses: draft.streakOn ? numberOf(draft.streak) : null,
    revenge_multiplier: draft.multOn ? numberOf(draft.mult) : null,
    revenge_window_min: numberOf(draft.windowMin),
    cooldown_min: numberOf(draft.cooldownMin),
    day_start_utc_hour: numberOf(draft.hour),
    max_trades_day: draft.tradesOn ? numberOf(draft.trades) : null,
    close_at_utc_min: draft.closeOn ? minuteOf(draft.close) : null,
    close_positions: draft.closePositions,
  };
}

export function sameConfig(a: TiltConfig, b: TiltConfig): boolean {
  return (
    a.mode === b.mode &&
    a.daily_max_loss_usd === b.daily_max_loss_usd &&
    a.daily_max_loss_pct === b.daily_max_loss_pct &&
    a.max_consecutive_losses === b.max_consecutive_losses &&
    a.revenge_multiplier === b.revenge_multiplier &&
    a.revenge_window_min === b.revenge_window_min &&
    a.cooldown_min === b.cooldown_min &&
    a.day_start_utc_hour === b.day_start_utc_hour &&
    (a.max_trades_day ?? null) === (b.max_trades_day ?? null) &&
    (a.close_at_utc_min ?? null) === (b.close_at_utc_min ?? null) &&
    (a.close_positions ?? true) === (b.close_positions ?? true)
  );
}

/** What `next` would loosen compared with `now`, in the core's words; null when it only tightens or changes nothing (hl_engines::tilt::loosened_by). */
export function loosened(now: TiltConfig, next: TiltConfig): string | null {
  const raised = (before: number | null, after: number | null) => (before !== null && after !== null ? after > before : before !== null && after === null);
  if (now.mode === "hard" && next.mode !== "hard") return "the mode";
  if (raised(now.daily_max_loss_usd, next.daily_max_loss_usd)) return "the daily loss limit";
  if (raised(now.daily_max_loss_pct, next.daily_max_loss_pct)) return "the daily loss limit in percent";
  if (raised(now.max_consecutive_losses, next.max_consecutive_losses)) return "the losing streak limit";
  if (raised(now.revenge_multiplier, next.revenge_multiplier)) return "the size multiplier after a loss";
  if (next.revenge_window_min < now.revenge_window_min) return "the window of the size limit";
  if (next.cooldown_min < now.cooldown_min) return "the cooldown";
  if (next.day_start_utc_hour !== now.day_start_utc_hour) return "the hour the day starts";
  if (raised(now.max_trades_day, next.max_trades_day)) return "the limit of trades a day";
  if (now.close_at_utc_min !== null && (next.close_at_utc_min !== now.close_at_utc_min || (now.close_positions && !next.close_positions))) return "the closing time";
  return null;
}

/**
 * Why the settings cannot be saved while a hard lock runs: they can be tightened, not loosened. The core says the same
 * when it is asked; the form says it first, so a Save that cannot work is not offered.
 */
export function lockedProblem(now: TiltConfig, lock: TiltLock | null, next: TiltConfig, clockNow: number): string | null {
  if (now.mode !== "hard" || !lock || !lock.enforced || lock.until_ms <= clockNow) return null;
  const what = loosened(now, next);
  return what === null ? null : `Tilt Guard is locked for ${clock(leftMs(lock.until_ms, clockNow))} more: ${what} can be tightened, not loosened, until the lock ends`;
}

/** Turning Hard on asks once: it is a switch to Hard from Off or Soft. */
export function needsHardConfirm(saved: TiltConfig, next: TiltConfig): boolean {
  return next.mode === "hard" && saved.mode !== "hard";
}

/** Whether any limit of the settings is switched on (the size limit after a loss counts). */
export function hasLimits(config: TiltConfig): boolean {
  return config.daily_max_loss_usd !== null || config.daily_max_loss_pct !== null || config.max_consecutive_losses !== null || config.revenge_multiplier !== null || (config.max_trades_day ?? null) !== null || (config.close_at_utc_min ?? null) !== null;
}

/** What the palette's "Toggle Tilt Guard" does now, and why it does nothing when it cannot. */
export interface TiltToggle {
  /** the mode it sets, the limits as they are; null while it cannot run */
  next: "off" | "soft" | null;
  label: string;
  hint: string;
  /** why it cannot run now: the row stays listed with this in place of its hint */
  disabled: string | null;
}

export const TILT_TOGGLE_LABEL = "Toggle Tilt Guard";

/**
 * Off turns Soft on, Soft turns the guard off. A Hard guard is never turned off from here, lock or no lock: it is a discipline
 * tool, and one keystroke must not be the way out of it (Setup is: the core only holds the mode while a hard lock runs, and
 * then says the words of `lockedProblem`). Turning Hard on asks first and is Setup's too.
 */
export function tiltToggle(tilt: TiltView | null | undefined, now: number): TiltToggle {
  if (!tilt || !isTiltMode(tilt.mode)) return { next: null, label: TILT_TOGGLE_LABEL, hint: "", disabled: "waiting for the desk: an older engine has no Tilt Guard" };
  if (tilt.mode === "off") {
    return { next: "soft", label: `${TILT_TOGGLE_LABEL} on (soft)`, hint: hasLimits(tilt.config) ? "off now · Soft warns and refuses nothing" : "off now · Soft, with no limit set yet", disabled: null };
  }
  if (tilt.mode === "soft") return { next: "off", label: `${TILT_TOGGLE_LABEL} off`, hint: "soft now · turns the guard off", disabled: null };
  const why = lockedProblem(tilt.config, runningLock(tilt, now), { ...tilt.config, mode: "off" }, now) ?? "a hard Tilt Guard is not turned off from the palette: change its mode in Setup, Risk & Execution";
  return { next: null, label: TILT_TOGGLE_LABEL, hint: "", disabled: why };
}

/** The answer of the desk as a view, or null when it is not one (an older core, a damaged message). */
export function readTilt(raw: unknown): TiltView | null {
  if (!raw || typeof raw !== "object") return null;
  const view = raw as Partial<TiltView>;
  if (!isTiltMode(view.mode) || !view.config || typeof view.config !== "object" || !view.day || !view.streak || !view.revenge) return null;
  return raw as TiltView;
}
