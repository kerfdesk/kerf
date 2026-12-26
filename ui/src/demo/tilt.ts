// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Tilt Guard on the sandbox's simulated core: a port of the desk's guard (crates/hl-engines/src/tilt.rs and
// crates/kerf/src/core_tilt.rs) with the same rules and the same words. It follows the simulated account's
// fills (a trade is one market's position from flat back to flat; its result is the realized P&L minus the
// fees), locks new entries when the day's loss or a losing streak reaches its limit, holds back an entry much
// larger than the trade that just lost, and never stands in the way of a close, a reduce-only order, a stop,
// CANCEL ALL or FLATTEN ALL. The settings are kept in this browser (`{"schema_version": 1, "config": ...}`);
// the day's figures and a lock start over with every visit. No DOM, erasable TypeScript only.

import { MAX_LOSS_USD, MAX_MINUTES, MAX_MULTIPLIER, MAX_STREAK, MAX_TRADES, clock } from "../tilt.ts";
import type { TiltConfig, TiltLockKind, TiltMode, TiltView } from "../types";

export const TILT_SCHEMA = 1;
export const TILT_STORAGE_KEY = "kerf.sandbox.tilt";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** A position smaller than this share of its peak is flat (float dust of partial fills). */
const FLAT_EPS = 1e-9;
/** In soft mode the same warning is not repeated more often than this. */
const WARN_EVERY_MS = 30_000;
/** The desk acts on the closing time only this long after it. */
const CLOSING_WINDOW_MS = 5 * MINUTE_MS;

export const DEFAULT_CONFIG: TiltConfig = {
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

interface Lock {
  kind: TiltLockKind;
  reason: string;
  since_ms: number;
  until_ms: number;
}

interface LastLoss {
  t_ms: number;
  coin: string;
  notional_usd: number;
  net_usd: number;
}

interface OpenTrade {
  /** signed: positive long */
  size: number;
  /** realized minus fees so far */
  net_usd: number;
  peak_usd: number;
  peak_size: number;
}

/** What the guard remembers. */
export interface TiltState {
  day: number;
  day_net_usd: number;
  day_start_equity: number | null;
  day_trades: number;
  day_wins: number;
  day_losses: number;
  /** trades opened in the day, the ones still open among them */
  day_opened: number;
  /** the trading day whose closing time has been dealt with */
  closed_day: number | null;
  closing_holds: boolean;
  streak: number;
  last_loss: LastLoss | null;
  lock: Lock | null;
  open: Map<string, OpenTrade>;
  blocked: number;
  last_block: string | null;
}

export function freshState(): TiltState {
  return { day: 0, day_net_usd: 0, day_start_equity: null, day_trades: 0, day_wins: 0, day_losses: 0, day_opened: 0, closed_day: null, closing_holds: false, streak: 0, last_loss: null, lock: null, open: new Map(), blocked: 0, last_block: null };
}

/** One fill of the account. */
export interface TiltFill {
  coin: string;
  is_buy: boolean;
  sz: number;
  px: number;
  /** what the (paper) exchange says the fill realized, before fees */
  realized: number | null;
  fees: number;
  t_ms: number;
}

export type TiltEvent = { kind: "locked"; lock: Lock } | { kind: "unlocked"; lock: TiltLockKind } | { kind: "day_rolled" } | { kind: "closing_time"; positions: boolean; late: boolean };

export type Verdict = { kind: "allow" } | { kind: "warn"; message: string } | { kind: "refuse"; message: string };

/** The settings as given, or which one is out of range (hl_engines::tilt::TiltConfig::checked). */
export function checkedConfig(config: TiltConfig): string | null {
  const finite = (value: number) => typeof value === "number" && Number.isFinite(value);
  if (config.daily_max_loss_usd !== null && !(finite(config.daily_max_loss_usd) && config.daily_max_loss_usd >= 1 && config.daily_max_loss_usd <= MAX_LOSS_USD)) return `the daily loss limit is between $1 and $${MAX_LOSS_USD.toFixed(0)}`;
  if (config.daily_max_loss_pct !== null && !(finite(config.daily_max_loss_pct) && config.daily_max_loss_pct >= 0.1 && config.daily_max_loss_pct <= 100)) return "the daily loss limit in percent is between 0.1 and 100";
  if (config.max_consecutive_losses !== null && !(Number.isInteger(config.max_consecutive_losses) && config.max_consecutive_losses >= 1 && config.max_consecutive_losses <= MAX_STREAK)) return `the losing streak limit is between 1 and ${MAX_STREAK} trades`;
  if (config.revenge_multiplier !== null && !(finite(config.revenge_multiplier) && config.revenge_multiplier >= 1 && config.revenge_multiplier <= MAX_MULTIPLIER)) return `the size multiplier after a loss is between 1 and ${MAX_MULTIPLIER.toFixed(0)}`;
  if (!(Number.isInteger(config.revenge_window_min) && config.revenge_window_min >= 1 && config.revenge_window_min <= MAX_MINUTES)) return `the size limit after a loss holds for 1 to ${MAX_MINUTES} minutes`;
  if (!(Number.isInteger(config.cooldown_min) && config.cooldown_min >= 1 && config.cooldown_min <= MAX_MINUTES)) return `the cooldown is between 1 and ${MAX_MINUTES} minutes`;
  if (!(Number.isInteger(config.day_start_utc_hour) && config.day_start_utc_hour >= 0 && config.day_start_utc_hour <= 23)) return "the day starts at an hour between 0 and 23 (UTC)";
  if (config.max_trades_day !== null && !(Number.isInteger(config.max_trades_day) && config.max_trades_day >= 1 && config.max_trades_day <= MAX_TRADES)) return `the limit of trades a day is between 1 and ${MAX_TRADES}`;
  if (config.close_at_utc_min !== null) {
    if (!(Number.isInteger(config.close_at_utc_min) && config.close_at_utc_min >= 0 && config.close_at_utc_min < 1_440)) return "the closing time is between 00:00 and 23:59 (UTC)";
    if (config.close_at_utc_min === config.day_start_utc_hour * 60) return "the closing time is the moment the day starts: choose another";
  }
  return null;
}

/** What `next` would loosen compared with `now`, in words; null when it only tightens them (hl_engines::tilt::TiltConfig::loosened_by). */
export function loosenedBy(now: TiltConfig, next: TiltConfig): string | null {
  const raised = (before: number | null, after: number | null) => (before !== null && after !== null ? after > before : before !== null);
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

const money = (value: number) => value.toFixed(2);

/** The guard itself: the same arithmetic as hl_engines::tilt::Tilt, with the clock passed in. */
export class TiltEngine {
  config: TiltConfig;
  state: TiltState;
  dirty = false;

  constructor(config: TiltConfig = DEFAULT_CONFIG, state: TiltState = freshState()) {
    this.config = checkedConfig(config) === null ? { ...config } : { ...DEFAULT_CONFIG };
    this.state = state;
  }

  private dayOf(now: number): number {
    return Math.floor(Math.max(0, now - this.config.day_start_utc_hour * HOUR_MS) / DAY_MS);
  }

  private dayStart(day: number): number {
    return day * DAY_MS + this.config.day_start_utc_hour * HOUR_MS;
  }

  /** The closing time of a trading day. */
  private closesAt(day: number): number | null {
    const minute = this.config.close_at_utc_min;
    return minute === null ? null : this.dayStart(day) + ((minute + 1_440 - this.config.day_start_utc_hour * 60) % 1_440) * MINUTE_MS;
  }

  /** A new day's figures. */
  private beginDay(day: number) {
    Object.assign(this.state, { day, day_net_usd: 0, day_start_equity: null, day_trades: 0, day_wins: 0, day_losses: 0, day_opened: 0, closing_holds: false });
  }

  /** Whether the closing time of this day has just been reached. */
  private closing(now: number): TiltEvent | null {
    const closes = this.closesAt(this.state.day);
    if (closes === null || now < closes || this.state.closed_day === this.state.day) return null;
    this.state.closed_day = this.state.day;
    this.state.closing_holds = true;
    this.dirty = true;
    return { kind: "closing_time", positions: this.config.close_positions, late: now >= closes + CLOSING_WINDOW_MS };
  }

  /** The daily limit in force, USD (positive): the smaller of the dollar limit and the percent of the day's first account value. */
  private dailyLimit(): number | null {
    const equity = this.state.day_start_equity;
    const pct = this.config.daily_max_loss_pct !== null && equity !== null && equity > 0 ? (equity * this.config.daily_max_loss_pct) / 100 : null;
    const usd = this.config.daily_max_loss_usd;
    if (usd !== null && pct !== null) return Math.min(usd, pct);
    return usd ?? pct;
  }

  private lockActive(now: number): Lock | null {
    const lock = this.state.lock;
    return lock && now < lock.until_ms ? lock : null;
  }

  /** New settings. While a hard lock runs they may only tighten. Throws the refusal's words. */
  setConfig(next: TiltConfig, now: number): TiltEvent[] {
    const problem = checkedConfig(next);
    if (problem) throw new Error(problem);
    let held = false;
    if (this.config.mode === "hard") {
      const lock = this.lockActive(now);
      if (lock) {
        const what = loosenedBy(this.config, next);
        if (what) throw new Error(`Tilt Guard is locked for ${clock(lock.until_ms - now)} more: ${what} can be tightened, not loosened, until the lock ends`);
        held = true;
      }
    }
    // A lock that no hard guard holds (a soft one, or one that has run out) belonged to the settings it was made under:
    // under the new ones it is judged again from the figures.
    const before = held ? null : this.state.lock;
    if (!held) this.state.lock = null;
    const hourChanged = next.day_start_utc_hour !== this.config.day_start_utc_hour;
    const closingChanged = next.close_at_utc_min !== this.config.close_at_utc_min;
    const wasOff = this.config.mode === "off";
    this.config = { ...next };
    if (hourChanged) this.beginDay(this.dayOf(now));
    if (hourChanged || closingChanged || wasOff) {
      // a closing time that had passed when it was set counts from the next day
      const day = this.dayOf(now);
      const closes = this.closesAt(day);
      this.state.closed_day = closes !== null && now >= closes ? day : null;
      this.state.closing_holds = false;
    }
    this.dirty = true;
    const ended = before && now < before.until_ms ? before : null;
    if (this.config.mode === "off") return ended ? [{ kind: "unlocked", lock: ended.kind }] : [];
    let events = this.evaluate(now);
    if (ended) {
      const lock = this.state.lock;
      if (lock && lock.kind === ended.kind) {
        // the same limit still holds: the lock goes on from when it began, it is not announced a second time
        if (lock.kind === "loss_streak") lock.until_ms = ended.since_ms + this.config.cooldown_min * MINUTE_MS;
        lock.since_ms = ended.since_ms;
        if (lock.until_ms > now) events = events.filter((event) => event.kind !== "locked");
        else {
          // the shorter cooldown has already passed
          this.state.lock = null;
          this.state.streak = 0;
          events = [{ kind: "unlocked", lock: ended.kind }];
        }
      } else if (!lock) events.push({ kind: "unlocked", lock: ended.kind });
    }
    return events;
  }

  /** Once a tick: the day rolls, a lock ends, the day's first account value is kept. */
  onTick(now: number, equity: number | null): TiltEvent[] {
    const events = this.roll(now, equity);
    const closing = this.config.mode === "off" ? null : this.closing(now);
    if (closing) events.push(closing, ...this.evaluate(now));
    return events;
  }

  /** The tick without the closing time: a fill never has the desk close its positions. */
  private roll(now: number, equity: number | null): TiltEvent[] {
    const events: TiltEvent[] = [];
    const day = this.dayOf(now);
    if (day !== this.state.day) {
      const first = this.state.day === 0 && this.state.day_trades === 0;
      this.beginDay(day);
      this.dirty = true;
      if (!first) events.push({ kind: "day_rolled" });
    }
    if (this.state.day_start_equity === null && equity !== null && Number.isFinite(equity) && equity > 0) {
      this.state.day_start_equity = equity;
      this.dirty = true;
    }
    const lock = this.state.lock;
    if (lock && now >= lock.until_ms) {
      this.state.lock = null;
      this.state.blocked = 0;
      this.state.last_block = null;
      // the streak that tripped is spent: counting starts over
      if (lock.kind === "loss_streak") this.state.streak = 0;
      this.dirty = true;
      events.push({ kind: "unlocked", lock: lock.kind });
    }
    if (this.config.mode !== "off") events.push(...this.evaluate(now));
    return events;
  }

  /** Checks the limits and starts a lock when one is reached. */
  private evaluate(now: number): TiltEvent[] {
    if (this.config.mode === "off") return [];
    let wanted: Lock | null = null;
    const limit = this.dailyLimit();
    if (limit !== null && this.state.day_net_usd <= -limit) {
      wanted = { kind: "daily_loss", reason: `the day is down $${money(-this.state.day_net_usd)}, at the daily loss limit of $${money(limit)}`, since_ms: now, until_ms: this.dayStart(this.state.day + 1) };
    }
    if (wanted === null && this.config.max_consecutive_losses !== null && this.state.streak >= this.config.max_consecutive_losses) {
      wanted = { kind: "loss_streak", reason: this.state.streak === 1 ? "1 losing trade in a row" : `${this.state.streak} losing trades in a row`, since_ms: now, until_ms: now + this.config.cooldown_min * MINUTE_MS };
    }
    // these two hold until the day ends, a streak's cooldown within it does not stand for them
    if (wanted?.kind !== "daily_loss") {
      const until_ms = this.dayStart(this.state.day + 1);
      const max = this.config.max_trades_day;
      if (this.state.closing_holds) wanted = { kind: "closing_time", reason: "the closing time of the day has passed", since_ms: now, until_ms };
      else if (max !== null && this.state.day_opened >= max) wanted = { kind: "trade_count", reason: `${this.state.day_opened} ${max === 1 ? "trade" : "trades"} opened today, the limit is ${max}`, since_ms: now, until_ms };
    }
    if (wanted === null) return [];
    const current = this.state.lock;
    // a lock of the same kind runs: it is not started again
    if (current && now < current.until_ms && current.kind === wanted.kind) return [];
    // a streak's cooldown does not shorten the day's lock
    if (current && now < current.until_ms && current.until_ms >= wanted.until_ms) return [];
    this.state.lock = wanted;
    this.state.blocked = 0;
    this.state.last_block = null;
    this.dirty = true;
    return [{ kind: "locked", lock: { ...wanted } }];
  }

  onFill(fill: TiltFill, now: number): TiltEvent[] {
    if (!(Number.isFinite(fill.sz) && fill.sz > 0 && Number.isFinite(fill.px) && fill.px > 0)) return [];
    const events = this.roll(now, null);
    const fees = Number.isFinite(fill.fees) ? fill.fees : 0;
    const realized = fill.realized !== null && Number.isFinite(fill.realized) ? fill.realized : 0;
    const net = realized - fees;
    this.state.day_net_usd += net;
    this.dirty = true;
    const signed = fill.is_buy ? fill.sz : -fill.sz;
    const trade = this.state.open.get(fill.coin) ?? { size: 0, net_usd: 0, peak_usd: 0, peak_size: 0 };
    this.state.open.set(fill.coin, trade);
    const before = trade.size;
    const after = before + signed;
    trade.net_usd += net;
    const flat = (size: number, peak: number) => Math.abs(size) <= FLAT_EPS * Math.max(peak, 1);
    const closes = before !== 0 && (flat(after, trade.peak_size) || Math.sign(before) !== Math.sign(after));
    if (closes) {
      const done = { ...trade };
      const opensOtherSide = !flat(after, done.peak_size);
      if (opensOtherSide) {
        // the rest of the fill opened the other side: a new trade
        this.state.open.set(fill.coin, { size: after, net_usd: 0, peak_usd: Math.abs(after) * fill.px, peak_size: Math.abs(after) });
      } else this.state.open.delete(fill.coin);
      if (opensOtherSide) this.state.day_opened += 1;
      this.closeTrade(fill.coin, done, Math.max(fill.t_ms, 1));
    } else {
      if (before === 0) this.state.day_opened += 1;
      trade.size = after;
      trade.peak_size = Math.max(trade.peak_size, Math.abs(after));
      trade.peak_usd = Math.max(trade.peak_usd, Math.abs(after) * fill.px);
    }
    events.push(...this.evaluate(now));
    return events;
  }

  private closeTrade(coin: string, trade: OpenTrade, t_ms: number) {
    this.state.day_trades += 1;
    if (trade.net_usd < 0) {
      this.state.day_losses += 1;
      this.state.streak += 1;
      this.state.last_loss = { t_ms, coin, notional_usd: trade.peak_usd, net_usd: trade.net_usd };
    } else if (trade.net_usd > 0) {
      this.state.day_wins += 1;
      this.state.streak = 0;
    }
  }

  /** The size limit after a loss, when it holds: the largest entry allowed, until when, and the trade that lost. */
  private revengeCap(now: number): { cap: number; until: number; loss: LastLoss } | null {
    const multiplier = this.config.revenge_multiplier;
    const loss = this.state.last_loss;
    if (multiplier === null || !loss) return null;
    const until = loss.t_ms + this.config.revenge_window_min * MINUTE_MS;
    return now < until && loss.notional_usd > 0 ? { cap: loss.notional_usd * multiplier, until, loss } : null;
  }

  /** A new entry of `notional` (when the caller knows it) asks to go out. */
  checkEntry(notional: number | null, now: number): Verdict {
    if (this.config.mode === "off") return { kind: "allow" };
    let message: string | null = null;
    const lock = this.lockActive(now);
    const cap = this.revengeCap(now);
    if (lock) {
      message = `Tilt Guard: new entries are locked for ${clock(lock.until_ms - now)} more (${lock.reason}). Closing positions, reduce-only orders and FLATTEN ALL stay available`;
    } else if (cap && notional !== null && Number.isFinite(notional) && notional > cap.cap + 1e-9) {
      message = `Tilt Guard: this entry is $${money(notional)}, above $${money(cap.cap)} - ${this.config.revenge_multiplier ?? 1}x the $${money(cap.loss.notional_usd)} trade on ${cap.loss.coin} that just lost. Larger sizes are held back for ${clock(cap.until - now)} more`;
    }
    if (message === null) return { kind: "allow" };
    if (this.config.mode === "soft") return { kind: "warn", message };
    this.state.blocked = Math.min(this.state.blocked + 1, 4_294_967_295);
    this.state.last_block = message;
    this.dirty = true;
    return { kind: "refuse", message };
  }

  view(now: number): Omit<TiltView, "note" | "paper"> {
    const day = this.dayOf(now);
    // a view asked before the first tick of a new day shows the new day, empty
    const current = day === this.state.day;
    const revenge = this.revengeCap(now);
    const lock = this.lockActive(now);
    return {
      schema_version: TILT_SCHEMA,
      mode: this.config.mode,
      config: { ...this.config },
      day: {
        start_ms: this.dayStart(day),
        ends_ms: this.dayStart(day + 1),
        net_usd: current ? this.state.day_net_usd : 0,
        limit_usd: this.dailyLimit(),
        start_equity: current ? this.state.day_start_equity : null,
        trades: current ? this.state.day_trades : 0,
        wins: current ? this.state.day_wins : 0,
        losses: current ? this.state.day_losses : 0,
        opened: current ? this.state.day_opened : 0,
        max_trades: this.config.max_trades_day,
        closes_ms: this.closesAt(day),
      },
      streak: { losses: this.state.streak, max: this.config.max_consecutive_losses },
      revenge: { active: revenge !== null, until_ms: revenge ? revenge.until : null, base_usd: revenge ? revenge.loss.notional_usd : null, max_entry_usd: revenge ? revenge.cap : null, coin: revenge ? revenge.loss.coin : null },
      lock: lock && this.config.mode !== "off" ? { kind: lock.kind, reason: lock.reason, since_ms: lock.since_ms, until_ms: lock.until_ms, left_ms: lock.until_ms - now, enforced: this.config.mode === "hard" } : null,
      blocked: this.state.blocked,
      last_block: this.state.last_block,
    };
  }

  takeDirty(): boolean {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }
}

// the settings of the sandbox, kept in this browser

type Store = Pick<Storage, "getItem" | "setItem">;

function pageStorage(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const isMode = (value: unknown): value is TiltMode => value === "off" || value === "soft" || value === "hard";

/** The settings as the core reads them: unknown keys are ignored, a missing one is its default. A value of the wrong type is a refusal. */
export function readConfig(raw: unknown): TiltConfig {
  const body = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const limit = (key: string): number | null => {
    const value = body[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "number") throw new Error(`the Tilt Guard settings are not valid: ${key} is not a number`);
    return value;
  };
  const count = (key: string, fallback: number): number => {
    const value = body[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number") throw new Error(`the Tilt Guard settings are not valid: ${key} is not a number`);
    return value;
  };
  if (body.mode !== undefined && !isMode(body.mode)) throw new Error("the Tilt Guard settings are not valid: mode is off, soft or hard");
  return {
    mode: isMode(body.mode) ? body.mode : "off",
    daily_max_loss_usd: limit("daily_max_loss_usd"),
    daily_max_loss_pct: limit("daily_max_loss_pct"),
    max_consecutive_losses: limit("max_consecutive_losses"),
    revenge_multiplier: limit("revenge_multiplier"),
    revenge_window_min: count("revenge_window_min", DEFAULT_CONFIG.revenge_window_min),
    cooldown_min: count("cooldown_min", DEFAULT_CONFIG.cooldown_min),
    day_start_utc_hour: count("day_start_utc_hour", DEFAULT_CONFIG.day_start_utc_hour),
    max_trades_day: limit("max_trades_day"),
    close_at_utc_min: limit("close_at_utc_min"),
    close_positions: body.close_positions !== false,
  };
}

/** The saved settings of the sandbox; a file that is damaged, of another version or out of range is the default (the guard off). */
export function loadConfig(storage: Store | null = pageStorage()): TiltConfig {
  if (!storage) return { ...DEFAULT_CONFIG };
  try {
    const saved = JSON.parse(storage.getItem(TILT_STORAGE_KEY) ?? "null") as { schema_version?: unknown; config?: unknown } | null;
    if (!saved || saved.schema_version !== TILT_SCHEMA) return { ...DEFAULT_CONFIG };
    const config = readConfig(saved.config);
    // read leniently: a limit of the wrong kind in the file is dropped, not thrown
    return checkedConfig(config) === null ? config : { ...DEFAULT_CONFIG };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

/** What the guard needs of the simulated desk. */
export interface TiltHost {
  now(): number;
  refuse(message: string): never;
  /** the paper account's value now, null before it has one */
  equity(): number | null;
  /** the signed position on a market (a spot pair: its tokens held), 0 when none */
  position(coin: string): number;
  isSpot(coin: string): boolean;
  log(owner: string, kind: string, coin: string, detail: string, result: string, ok: boolean): void;
  alert(level: "info" | "critical", coin: string, message: string): void;
  /** the closing time of a hard guard: FLATTEN ALL, or CANCEL ALL */
  close?(positions: boolean): void;
  /** where the settings are kept; none keeps them for this visit */
  storage?: Store | null;
}

/** The guard of the simulated desk: `core_tilt.rs` of the sandbox. */
export class SimTilt {
  readonly engine: TiltEngine;
  private lastWarn = 0;
  private storage: Store | null;
  private host: TiltHost;

  constructor(host: TiltHost) {
    this.host = host;
    this.storage = host.storage === undefined ? pageStorage() : host.storage;
    this.engine = new TiltEngine(loadConfig(this.storage));
  }

  /** Once a tick: the day rolls and a lock ends. */
  tick() {
    this.announce(this.engine.onTick(this.host.now(), this.host.equity()));
  }

  /** A fill of the simulated account, with what it realized (a perp's; a spot pair's fills are not trades of the guard). */
  onFill(fill: Omit<TiltFill, "t_ms">) {
    const now = this.host.now();
    this.announce(this.engine.onFill({ ...fill, t_ms: now }, now));
  }

  private announce(events: TiltEvent[]) {
    const now = this.host.now();
    for (const event of events) {
      if (event.kind === "locked") {
        const hard = this.engine.config.mode === "hard";
        const left = clock(Math.max(0, event.lock.until_ms - now));
        const text = hard
          ? `Tilt Guard: ${event.lock.reason} - new entries are locked for ${left}. Closing positions and FLATTEN ALL stay available`
          : `Tilt Guard (soft): ${event.lock.reason} - a hard guard would lock new entries for ${left}. Nothing is refused in soft mode`;
        this.host.log("tilt", "tilt", "", text, hard ? "locked" : "warned", true);
        this.host.alert("critical", "", text);
      } else if (event.kind === "unlocked") {
        const what = event.lock === "loss_streak" ? "the cooldown is over" : "the trading day is over";
        const text = `Tilt Guard: ${what} - new entries are open again`;
        this.host.log("tilt", "tilt", "", text, "unlocked", true);
        this.host.alert("info", "", text);
      } else if (event.kind === "closing_time" && !event.late) {
        const what = event.positions ? "FLATTEN ALL" : "CANCEL ALL";
        const hard = this.engine.config.mode === "hard";
        if (hard) this.host.close?.(event.positions);
        const text = hard ? `Tilt Guard: the closing time - ${what}` : `Tilt Guard (soft): the closing time - a hard guard would press ${what} now. Nothing is sent in soft mode`;
        this.host.log("tilt", "tilt", "", text, hard ? "sent" : "warned", true);
        this.host.alert("critical", "", text);
      }
    }
  }

  /** Whether an order of `size` coins on `side` only takes exposure off: a sell of spot tokens, or a perp order against the position and no larger than it. */
  private reduces(coin: string, isBuy: boolean, size: number | null): boolean {
    if (this.host.isSpot(coin)) return !isBuy;
    const position = this.host.position(coin);
    if (position === 0 || position > 0 === isBuy) return false;
    return size !== null && size <= Math.abs(position) * (1 + 1e-9);
  }

  /** Asked before an order that is not reduce-only goes out: refuses with the guard's words when a hard lock or the size limit holds. */
  gate(coin: string, isBuy: boolean, size: number | null, notional: number | null) {
    if (this.engine.config.mode === "off") return;
    if (this.reduces(coin, isBuy, size)) return;
    const now = this.host.now();
    const verdict = this.engine.checkEntry(notional, now);
    if (verdict.kind === "allow") return;
    if (verdict.kind === "warn") {
      if (now >= this.lastWarn + WARN_EVERY_MS) {
        this.lastWarn = now;
        this.host.alert("info", coin, `${verdict.message} (soft mode: the order went out)`);
      }
      return;
    }
    this.host.log("tilt", "tilt", coin, verdict.message, "refused", false);
    this.host.refuse(verdict.message);
  }

  /** `GET /api/tilt` and the `tilt` of the state push. */
  view(): TiltView {
    return { ...this.engine.view(this.host.now()), note: null, paper: true };
  }

  /** `POST /api/tilt/config`: the settings as given, or the refusal in the core's words; the answer is the view. */
  configure(body: unknown): TiltView {
    const now = this.host.now();
    let config: TiltConfig;
    try {
      config = readConfig(body);
      this.announce(this.engine.setConfig(config, now));
    } catch (error) {
      return this.host.refuse(error instanceof Error ? error.message : String(error));
    }
    this.engine.takeDirty();
    this.save();
    return this.view();
  }

  private save() {
    if (!this.storage) return;
    try {
      this.storage.setItem(TILT_STORAGE_KEY, JSON.stringify({ schema_version: TILT_SCHEMA, config: this.engine.config }));
    } catch {
      // kept for this visit only
    }
  }
}
