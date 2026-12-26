// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Conditional breakout entries on the sandbox's simulated core: armed with nothing on the exchange,
// fired once when the mark (the book mid of a spot pair) has crossed the level on two readings at
// least 300 ms apart, with one order capped from the level, and the exchange stop armed on what
// filled. An exchange trigger (perps, IOC style) rests on the simulated exchange from the moment it
// is armed and fires on the first mark beyond the level, with no confirming readings. The desk
// engine's rules and words, simplified like the rest of the simulator: an order that takes fills at
// the touch at once and in full, or not at all when the touch is beyond the cap.
// No DOM, erasable TypeScript only.

import type { EngineEvent, EntryState, ProtectConfig, Timing } from "../types";
import { breakevenProblem } from "./protection.ts";

const CONFIRM_READINGS = 2;
const CONFIRM_MS = 300;
const MAX_READING_GAP_MS = 5_000;
const DEFAULT_CAP_BPS = 20;
const DEFAULT_REST_MS = 60_000;
const MIN_ORDER_USD = 10;
const MAX_ENTRIES = 16;
const FINISHED_KEEP = 20;
const EVENTS_KEEP = 40;
/** what the core says of an exchange trigger */
const EXCHANGE_TRIGGER_NOTICE = "the trigger rests on Hyperliquid and fires there even while KERF is closed; the exchange stop is attached by KERF when it fills, so only while KERF runs";

/** A market as an entry sees it. */
export interface EntryQuote {
  coin: string;
  name: string;
  spot: boolean;
  base: string | null;
  bid: number;
  ask: number;
  /** what crosses: the mark of a perp, the book mid of a spot pair */
  trigger: number;
  /** price decimals, tick and lot */
  d: number;
  tick: number;
  szDecimals: number;
  lot: number;
  /** taker plus builder fee, a fraction */
  fee: number;
}

export interface EntryStop {
  stop_pct: number | null;
  stop_px: number | null;
  tp_pct: number | null;
  tp_px: number | null;
}

/** What an entry needs of the simulated desk. */
export interface EntryHost {
  now(): number;
  nextId(): number;
  /** refuses an unknown market */
  quote(coin: unknown): EntryQuote;
  refuse(message: string): never;
  /** market data flows (no reconnect drill running) */
  live(): boolean;
  net(decide?: boolean): Timing;
  log(owner: string, kind: string, coin: string, detail: string, result: string, timing?: Timing, ok?: boolean): void;
  alert(level: "info" | "critical", coin: string, message: string): void;
  /** a taker fill at `px`, booked to the account */
  take(coin: string, isBuy: boolean, qty: number, px: number, owner: string): void;
  /** a resting order whose fills are booked and then reach `onFill`; its order id */
  rest(coin: string, isBuy: boolean, px: number, sz: number, owner: string, onFill: (qty: number, px: number) => void): number;
  /** true when the order was still resting */
  cancel(oid: number, owner: string): boolean;
  stop(raw: unknown, isLong: boolean, price: number): EntryStop | null;
  armStop(id: number, coin: string, stop: EntryStop, qty: number): void;
  protect(coin: string, config: ProtectConfig): void;
  /** the free balance of the base token of a spot pair */
  spotTokens(coin: string): number;
  /** Tilt Guard: asked before an entry is armed; refuses in the guard's words */
  gate?(coin: string, isBuy: boolean, notionalUsd: number | null): void;
}

interface SimEntry {
  id: number;
  coin: string;
  isBuy: boolean;
  cross: "up" | "down";
  level: number;
  limit: number;
  total: number;
  style: "ioc" | "limit";
  capBps: number;
  restMs: number;
  expiresAt: number | null;
  stop: EntryStop | null;
  protect: ProtectConfig | null;
  riskUsd: number | null;
  /** `exchange`: the trigger rests on the simulated exchange, which fires it */
  trigger: "local" | "exchange";
  state: EntryState;
  reason: string;
  run: { first: number; last: number; count: number } | null;
  held: string | null;
  lastPx: number | null;
  filled: number;
  filledUsd: number;
  protectSent: boolean;
  created: number;
  fired: number | null;
  finished: number | null;
  restUntil: number | null;
  oid: number | null;
  events: EngineEvent[];
}

interface Plan {
  q: EntryQuote;
  isBuy: boolean;
  cross: "up" | "down";
  level: number;
  limit: number;
  total: number;
  style: "ioc" | "limit";
  capBps: number;
  restMs: number;
  expiresAt: number | null;
  stop: EntryStop | null;
  protect: ProtectConfig | null;
  riskUsd: number | null;
  loss: number | null;
  trigger: "local" | "exchange";
}

type Json = Record<string, unknown>;

const wire = (value: number, decimals: number): string => String(Number(value.toFixed(decimals)));
const shown = (value: number): string => String(Math.round(value * 1e8) / 1e8);
const OPEN: readonly EntryState[] = ["waiting", "armed", "fired", "resting", "closing"];
const BAD: readonly EntryState[] = ["missed", "failed", "interrupted"];

export class SimEntries {
  private host: EntryHost;
  private list: SimEntry[] = [];

  constructor(host: EntryHost) {
    this.host = host;
  }

  /** `/api/entry/*` */
  request(path: string, body: Json): unknown {
    switch (path) {
      case "/api/entry/preview":
        return this.numbers(this.plan(body));
      case "/api/entry/start":
        return this.start(body);
      case "/api/entry/cancel": {
        const entry = this.list.find((e) => e.id === Number(body.id)) ?? this.host.refuse("no such entry");
        if (!OPEN.includes(entry.state)) this.host.refuse("this entry is already finished");
        this.cancel(entry, "canceled by the user");
        return { id: entry.id };
      }
      case "/api/entry/move":
        return this.move(Number(body.id), Number(body.level));
      default:
        return this.host.refuse(`${path}: unknown request`);
    }
  }

  /** One tick of the simulated clock: waiting entries read the price, resting ones count down. */
  step() {
    const now = this.host.now();
    const live = this.host.live();
    for (const entry of [...this.list]) {
      if (entry.state === "waiting") {
        if (entry.expiresAt !== null && now >= entry.expiresAt) {
          this.finish(entry, "expired", "expired: the level was not crossed in time");
          continue;
        }
        if (!live) {
          entry.held = "market data is stale (reconnect drill: market data paused)";
          entry.run = null;
          continue;
        }
        entry.held = null;
        this.read(entry, this.host.quote(entry.coin), now);
      } else if (entry.state === "armed") {
        // the exchange watches the level, whether the desk's feed is up or not
        if (entry.expiresAt !== null && now >= entry.expiresAt) {
          this.finish(entry, "expired", "expired: the level was not crossed in time - its trigger was canceled");
          continue;
        }
        const q = this.host.quote(entry.coin);
        entry.lastPx = q.trigger;
        if (entry.cross === "up" ? q.trigger >= entry.level : q.trigger <= entry.level) this.fire(entry, q, q.trigger, now);
      } else if (entry.state === "resting" && entry.restUntil !== null && now >= entry.restUntil) {
        this.closeRest(entry, `the rest was canceled after ${Math.round(entry.restMs / 1000)} s`, `nothing filled at ${this.limitText(entry)} within ${Math.round(entry.restMs / 1000)} s: the order was canceled`);
      }
    }
    const finished = this.list.filter((e) => !OPEN.includes(e.state));
    if (finished.length > FINISHED_KEEP) {
      const drop = new Set(finished.slice(FINISHED_KEEP).map((e) => e.id));
      this.list = this.list.filter((e) => !drop.has(e.id));
    }
  }

  /** CANCEL ALL, FLATTEN ALL (every market) and cancel one market: how many entries stopped. */
  cancelAll(coin: string | null, why: string): number {
    let stopped = 0;
    for (const entry of this.list) {
      if (!OPEN.includes(entry.state) || (coin !== null && entry.coin !== coin)) continue;
      this.cancel(entry, why);
      stopped += 1;
    }
    return stopped;
  }

  /** The orders table's cancel on an entry's resting order. */
  cancelOrder(oid: number): boolean {
    const entry = this.list.find((e) => e.oid === oid && e.state === "resting");
    if (!entry) return false;
    this.cancel(entry, "canceled by the user");
    return true;
  }

  dismiss(id: number): boolean {
    const before = this.list.length;
    this.list = this.list.filter((e) => e.id !== id || OPEN.includes(e.state));
    return this.list.length < before;
  }

  running(): number {
    return this.list.filter((e) => OPEN.includes(e.state)).length;
  }

  json(): Json[] {
    return this.list.map((e) => this.entryJson(e));
  }

  // arming

  private plan(body: Json): Plan {
    const { host } = this;
    const q = host.quote(body.coin);
    const isBuy = body.is_buy !== false;
    const cross: "up" | "down" = body.cross === "up" || body.cross === "down" ? body.cross : isBuy ? "up" : "down";
    if (q.spot && body.exchange_stop) host.refuse(`an exchange stop is not available on a spot market (${q.name})`);
    if (q.spot && body.protect) host.refuse(`a stop protector is not available on a spot market (${q.name})`);
    const raw = Number(body.level);
    if (!(raw > 0) || !Number.isFinite(raw)) host.refuse("enter a trigger level above zero");
    const level = this.snap(q, raw);
    const price = q.trigger;
    const crossed = cross === "up" ? price >= level : price <= level;
    if (crossed) {
      host.refuse(
        cross === "up"
          ? `the price (${shown(price)}) is already at or above the level (${shown(level)}): a cross-up entry is armed from below its level`
          : `the price (${shown(price)}) is already at or below the level (${shown(level)}): a cross-down entry is armed from above its level`,
      );
    }
    const capBps = body.cap_bps == null ? DEFAULT_CAP_BPS : Number(body.cap_bps);
    if (!(capBps >= 1 && capBps <= 500)) host.refuse("the slippage cap must be between 1 and 500 bps");
    const style = body.style === "limit" ? "limit" : "ioc";
    const triggerName = body.trigger == null ? "local" : String(body.trigger);
    if (triggerName !== "local" && triggerName !== "exchange") host.refuse(`unknown trigger '${triggerName}' (local or exchange)`);
    const trigger = triggerName === "exchange" ? "exchange" : "local";
    if (trigger === "exchange") {
      if (q.spot) host.refuse("Hyperliquid has no trigger orders on spot pairs: use the local trigger");
      if (style !== "ioc") host.refuse("an exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger");
    }
    const restMs = body.rest_s == null ? DEFAULT_REST_MS : Math.round(Number(body.rest_s) * 1000);
    if (style === "limit" && !(restMs >= 1000 && restMs <= 86_400_000)) host.refuse("the resting time must be between 1 second and 24 hours");
    let expiresAt: number | null = null;
    if (body.expires_in_s != null) {
      if (!(Number(body.expires_in_s) >= 1)) host.refuse("the expiry must be at least one second from now");
      expiresAt = host.now() + Math.round(Number(body.expires_in_s) * 1000);
    }
    const limit = this.limitOf(q, isBuy, level, capBps);
    const stop = host.stop(body.exchange_stop, isBuy, level);
    const protect = body.protect && typeof body.protect === "object" ? (body.protect as ProtectConfig) : null;
    if (protect && !stop) host.refuse("Auto-BE / trailing moves the entry's exchange stop: attach a stop-loss to use it");
    // the core checks the config when the entry is armed, not when its stop is hit
    const protectProblem = protect?.mode === "auto_be" ? breakevenProblem(protect) : null;
    if (protectProblem) host.refuse(protectProblem);
    const riskUsd = body.risk_usd == null ? null : Number(body.risk_usd);
    let total: number;
    if (riskUsd !== null) {
      if (!(riskUsd > 0)) host.refuse("enter the dollar amount you are willing to lose");
      const unit = this.unitLoss(q, isBuy, limit, stop) ?? host.refuse("Max Risk sizes the entry from its exchange stop: attach a stop (a distance or a price) on the losing side of the level");
      total = this.lots(q, riskUsd / unit);
      if (!(total > 0)) host.refuse("the risk is smaller than one lot at this stop distance");
    } else if (Number(body.size) > 0) {
      total = this.lots(q, Number(body.size));
    } else if (Number(body.usd) > 0) {
      total = this.lots(q, Number(body.usd) / level);
    } else {
      return host.refuse("enter a size");
    }
    if (total * Math.min(level, limit) < MIN_ORDER_USD) host.refuse("order must be worth at least $10");
    if (stop?.stop_px != null && (isBuy ? stop.stop_px >= Math.min(level, limit) : stop.stop_px <= Math.max(level, limit))) {
      host.refuse(`a ${isBuy ? "long" : "short"}'s stop must be ${isBuy ? "below" : "above"} the price: the entry fills between ${this.px(q, level)} and ${this.px(q, limit)}`);
    }
    if (q.spot && !isBuy) {
      const free = this.lots(q, host.spotTokens(q.coin));
      if (total > free) host.refuse(`${q.name}: ${wire(free, q.szDecimals)} ${q.base} free and this entry sells ${wire(total, q.szDecimals)} - there is no short on spot`);
    }
    const unit = this.unitLoss(q, isBuy, limit, stop);
    return { q, isBuy, cross, level, limit, total, style, capBps, restMs, expiresAt, stop, protect, riskUsd, loss: unit === null ? null : unit * total, trigger };
  }

  private numbers(plan: Plan): Json {
    const { q } = plan;
    return {
      coin: q.coin,
      is_buy: plan.isBuy,
      cross: plan.cross,
      level: wire(plan.level, q.d),
      limit_px: plan.limit.toFixed(q.d),
      size: wire(plan.total, q.szDecimals),
      notional_usd: plan.total * plan.level,
      price: q.trigger,
      trigger: q.spot ? "book mid" : "mark price",
      distance_pct: ((plan.level - q.trigger) / q.trigger) * 100,
      loss_at_stop_usd: plan.loss,
      risk_usd: plan.riskUsd,
      confirm_readings: plan.trigger === "exchange" ? 0 : CONFIRM_READINGS,
      confirm_ms: plan.trigger === "exchange" ? 0 : CONFIRM_MS,
      natural: (plan.cross === "up") === plan.isBuy,
      trigger_mode: plan.trigger,
      notice: plan.trigger === "exchange" ? EXCHANGE_TRIGGER_NOTICE : null,
    };
  }

  private start(body: Json): Json {
    const plan = this.plan(body);
    this.host.gate?.(plan.q.coin, plan.isBuy, plan.total * Math.min(plan.level, plan.limit));
    if (this.running() >= MAX_ENTRIES) this.host.refuse(`at most ${MAX_ENTRIES} entries can wait at once - cancel one first`);
    const now = this.host.now();
    const entry: SimEntry = {
      id: this.host.nextId(),
      coin: plan.q.coin,
      isBuy: plan.isBuy,
      cross: plan.cross,
      level: plan.level,
      limit: plan.limit,
      total: plan.total,
      style: plan.style,
      capBps: plan.capBps,
      restMs: plan.restMs,
      expiresAt: plan.expiresAt,
      stop: plan.stop,
      protect: plan.protect,
      riskUsd: plan.riskUsd,
      trigger: plan.trigger,
      state: plan.trigger === "exchange" ? "armed" : "waiting",
      reason: "",
      run: null,
      held: null,
      lastPx: plan.q.trigger,
      filled: 0,
      filledUsd: 0,
      protectSent: false,
      created: now,
      fired: null,
      finished: null,
      restUntil: null,
      oid: null,
      events: [],
    };
    this.list.unshift(entry);
    if (entry.trigger === "exchange") this.note(entry, "placed", `trigger sent to Hyperliquid: ${this.describe(entry)}`);
    else this.note(entry, "armed", `armed: ${this.describe(entry)}`);
    return { ...this.numbers(plan), id: entry.id };
  }

  private move(id: number, raw: number): Json {
    const { host } = this;
    const entry = this.list.find((e) => e.id === id) ?? host.refuse("no such entry");
    if (entry.state === "armed") host.refuse("this trigger rests on Hyperliquid: cancel it and arm a new one at the new level");
    if (entry.state !== "waiting") host.refuse("only a waiting entry can be moved");
    if (!(raw > 0) || !Number.isFinite(raw)) host.refuse("enter a trigger level above zero");
    const q = host.quote(entry.coin);
    const level = this.snap(q, raw);
    const price = q.trigger;
    if (entry.cross === "up" ? price >= level : price <= level) {
      host.refuse(
        entry.cross === "up"
          ? `the price (${shown(price)}) is already at or above the level (${shown(level)}): a cross-up entry is armed from below its level`
          : `the price (${shown(price)}) is already at or below the level (${shown(level)}): a cross-down entry is armed from above its level`,
      );
    }
    const limit = this.limitOf(q, entry.isBuy, level, entry.capBps);
    let total = entry.total;
    if (entry.riskUsd !== null) {
      const unit = this.unitLoss(q, entry.isBuy, limit, entry.stop);
      if (unit) total = this.lots(q, entry.riskUsd / unit);
    }
    if (total * Math.min(level, limit) < MIN_ORDER_USD) host.refuse("order must be worth at least $10");
    const from = wire(entry.level, q.d);
    entry.level = level;
    entry.limit = limit;
    entry.total = total;
    entry.run = null;
    this.note(entry, "moved", `level moved ${from} -> ${wire(level, q.d)}`);
    return { id, level: wire(level, q.d), limit_px: limit.toFixed(q.d), size: wire(total, q.szDecimals) };
  }

  // the cross

  private read(entry: SimEntry, q: EntryQuote, now: number) {
    const price = q.trigger;
    entry.lastPx = price;
    const beyond = entry.cross === "up" ? price >= entry.level : price <= entry.level;
    if (!beyond) {
      entry.run = null;
      return;
    }
    // readings further apart than this are not in a row: nobody saw the price in between
    const run = entry.run && now - entry.run.last <= MAX_READING_GAP_MS && now >= entry.run.last ? { ...entry.run, last: now, count: entry.run.count + 1 } : { first: now, last: now, count: 1 };
    entry.run = run;
    if (run.count >= CONFIRM_READINGS && now - run.first >= CONFIRM_MS) this.fire(entry, q, price, now);
  }

  private fire(entry: SimEntry, q: EntryQuote, price: number, now: number) {
    const { host } = this;
    const level = wire(entry.level, q.d);
    const stopPx = entry.stop?.stop_px;
    const exchange = entry.trigger === "exchange";
    // the exchange fires its trigger without asking about the desk's stop
    if (!exchange && stopPx != null && (entry.isBuy ? price <= stopPx : price >= stopPx)) {
      this.finish(entry, "failed", `the price crossed ${level} and is already at its stop (${shown(price)} against a stop at ${shown(stopPx)}): the entry was not sent`);
      return;
    }
    if (q.spot && !entry.isBuy && entry.total > host.spotTokens(q.coin) + 1e-9) {
      this.finish(entry, "failed", `the entry order was refused: only ${wire(this.lots(q, host.spotTokens(q.coin)), q.szDecimals)} ${q.base} free to sell: there are no spot shorts - not sent again`);
      return;
    }
    entry.state = "fired";
    entry.fired = now;
    entry.run = null;
    const tif = entry.style === "ioc" ? "IOC" : "GTC";
    this.note(
      entry,
      "fired",
      exchange
        ? `the trigger fired on Hyperliquid (the mark crossed ${level} ${entry.cross}): ${entry.isBuy ? "BUY" : "SELL"} ${wire(entry.total, q.szDecimals)} at market, capped at ${this.limitText(entry)}`
        : `the price crossed ${level} ${entry.cross} (${shown(price)}): ${entry.isBuy ? "BUY" : "SELL"} ${wire(entry.total, q.szDecimals)} @ ${this.limitText(entry)} ${tif}`,
    );
    const owner = `entry#${entry.id}`;
    const touch = entry.isBuy ? q.ask : q.bid;
    const within = entry.isBuy ? touch <= entry.limit + 1e-12 : touch >= entry.limit - 1e-12;
    const order = `${entry.isBuy ? "BUY" : "SELL"} ${wire(entry.total, q.szDecimals)} @ ${this.limitText(entry)} ${entry.style === "ioc" ? "Ioc" : "Gtc"}`;
    if (within) {
      host.log(owner, entry.style === "ioc" ? "ioc" : "place", q.coin, order, `filled ${wire(entry.total, q.szDecimals)} @ ${this.px(q, touch)}`, host.net(true));
      this.filledSome(entry, entry.total, touch);
      return;
    }
    if (entry.style === "ioc") {
      host.log(owner, "ioc", q.coin, order, "no liquidity within the cap", host.net(true));
      this.finish(entry, "unfilled", `nothing to take within the cap (${this.limitText(entry)}): not chased`);
      return;
    }
    // nothing within the cap at the cross: the limit rests at the capped price for its time
    entry.oid = host.rest(q.coin, entry.isBuy, entry.limit, entry.total, owner, (qty, at) => this.filledSome(entry, qty, at));
    host.log(owner, "place", q.coin, order, `resting oid ${entry.oid}`, host.net(true));
    entry.state = "resting";
    entry.restUntil = now + entry.restMs;
    this.note(entry, "resting", `${wire(entry.total, q.szDecimals)} of ${wire(entry.total, q.szDecimals)} rests at ${this.limitText(entry)} for ${Math.round(entry.restMs / 1000)} s`);
  }

  /** A fill of the entry's order: the exchange stop takes it at once, the protection once the stop rests. */
  private filledSome(entry: SimEntry, qty: number, px: number) {
    const { host } = this;
    const q = host.quote(entry.coin);
    qty = Math.min(qty, Number((entry.total - entry.filled).toFixed(q.szDecimals)));
    if (!(qty > 0)) return;
    if (entry.state === "fired") host.take(q.coin, entry.isBuy, qty, px, `engine#${entry.id}`);
    entry.filled = Number((entry.filled + qty).toFixed(q.szDecimals));
    entry.filledUsd += qty * px;
    if (entry.stop && !q.spot) {
      host.armStop(entry.id, q.coin, entry.stop, qty);
      if (entry.protect && !entry.protectSent) {
        entry.protectSent = true;
        host.protect(q.coin, entry.protect);
      }
    }
    if (entry.total - entry.filled < q.lot / 2) {
      if (entry.oid !== null) host.cancel(entry.oid, `entry#${entry.id}`);
      this.finish(entry, "filled", `filled ${wire(entry.filled, q.szDecimals)} @ ${this.avgText(entry, q)}`);
    }
  }

  /** Pulls a resting remainder and ends on what filled. */
  private closeRest(entry: SimEntry, rest: string, nothing: string, nothingState: EntryState = "unfilled") {
    const q = this.host.quote(entry.coin);
    if (entry.oid !== null) this.host.cancel(entry.oid, `entry#${entry.id}`);
    entry.oid = null;
    if (entry.filled > 0) this.finish(entry, "filled", `filled ${wire(entry.filled, q.szDecimals)} of ${wire(entry.total, q.szDecimals)} @ ${this.avgText(entry, q)}: ${rest}`);
    else this.finish(entry, nothingState, nothing);
  }

  private cancel(entry: SimEntry, why: string) {
    if (entry.state === "waiting" || entry.state === "armed") this.finish(entry, "canceled", why);
    else if (entry.state === "resting") this.closeRest(entry, why, why, "canceled");
  }

  private finish(entry: SimEntry, state: EntryState, reason: string) {
    entry.state = state;
    entry.reason = reason;
    entry.finished = this.host.now();
    entry.run = null;
    entry.restUntil = null;
    entry.held = null;
    this.note(entry, state, reason);
  }

  /** The entry's event, its line in the execution log and, as the desk does it, an alert. */
  private note(entry: SimEntry, kind: string, text: string) {
    entry.events.unshift({ t_ms: this.host.now(), kind, text, decide_us: null, sign_us: null, ack_ms: null });
    if (entry.events.length > EVENTS_KEEP) entry.events.length = EVENTS_KEEP;
    const bad = BAD.includes(kind as EntryState);
    this.host.log(`entry#${entry.id}`, "entry", entry.coin, text, kind, undefined, !bad);
    if (bad) this.host.alert("critical", entry.coin, `entry#${entry.id}: ${text}`);
    else if (["fired", "filled", "unfilled", "expired"].includes(kind)) this.host.alert("info", entry.coin, `entry#${entry.id}: ${text}`);
  }

  // numbers

  private snap(q: EntryQuote, px: number): number {
    return Number((Math.round(px / q.tick) * q.tick).toFixed(q.d));
  }

  private px(q: EntryQuote, px: number): string {
    return wire(px, q.d);
  }

  private lots(q: EntryQuote, sz: number): number {
    return Number((Math.floor(sz / q.lot + 1e-9) * q.lot).toFixed(q.szDecimals));
  }

  /** The level moved by the cap against the order, on the grid and never beyond the cap. */
  private limitOf(q: EntryQuote, isBuy: boolean, level: number, capBps: number): number {
    const raw = level * (1 + ((isBuy ? 1 : -1) * capBps) / 10_000);
    const steps = isBuy ? Math.floor(raw / q.tick + 1e-9) : Math.ceil(raw / q.tick - 1e-9);
    return Number((steps * q.tick).toFixed(q.d));
  }

  /** The loss per unit at the stop from a fill at `entryPx`, fees included; `null` without a stop. */
  private unitLoss(q: EntryQuote, isBuy: boolean, entryPx: number, stop: EntryStop | null): number | null {
    if (!stop) return null;
    const stopPx = stop.stop_px ?? (stop.stop_pct ? entryPx * (1 - ((isBuy ? 1 : -1) * stop.stop_pct) / 100) : null);
    if (stopPx === null) return null;
    const adverse = isBuy ? entryPx - stopPx : stopPx - entryPx;
    return adverse > 0 ? adverse + (entryPx + stopPx) * q.fee : null;
  }

  private limitText(entry: SimEntry): string {
    return entry.limit.toFixed(this.host.quote(entry.coin).d);
  }

  private avgText(entry: SimEntry, q: EntryQuote): string {
    return entry.filled > 0 ? (entry.filledUsd / entry.filled).toFixed(q.d) : "";
  }

  private describe(entry: SimEntry): string {
    const q = this.host.quote(entry.coin);
    if (entry.trigger === "exchange") return `${entry.isBuy ? "BUY" : "SELL"} ${wire(entry.total, q.szDecimals)} when the mark crosses ${entry.cross} ${wire(entry.level, q.d)}: a trigger on Hyperliquid, market capped at ${this.limitText(entry)} (${shown(entry.capBps)} bps)`;
    const order = entry.style === "ioc" ? "IOC" : `limit resting ${Math.round(entry.restMs / 1000)} s`;
    return `${entry.isBuy ? "BUY" : "SELL"} ${wire(entry.total, q.szDecimals)} when the price crosses ${entry.cross} ${wire(entry.level, q.d)}, ${order} capped at ${this.limitText(entry)} (${shown(entry.capBps)} bps)`;
  }

  private entryJson(entry: SimEntry): Json {
    const q = this.host.quote(entry.coin);
    const waiting = entry.state === "waiting";
    return {
      id: entry.id,
      coin: entry.coin,
      name: q.name,
      trigger: q.spot ? "book mid" : "mark price",
      is_buy: entry.isBuy,
      cross: entry.cross,
      level: wire(entry.level, q.d),
      limit_px: this.limitText(entry),
      total_sz: wire(entry.total, q.szDecimals),
      style: entry.style,
      cap_bps: entry.capBps,
      rest_ms: entry.restMs,
      expires_ms: entry.expiresAt,
      state: entry.state,
      reason: entry.reason,
      held: waiting ? entry.held : null,
      refusal: null,
      confirm: [waiting ? (entry.run?.count ?? 0) : 0, entry.trigger === "exchange" ? 0 : CONFIRM_READINGS],
      last_px: entry.lastPx,
      filled_sz: wire(entry.filled, q.szDecimals),
      avg_px: entry.filled > 0 ? this.avgText(entry, q) : null,
      partial: entry.state === "filled" && entry.filled < entry.total,
      created_ms: entry.created,
      fired_ms: entry.fired,
      finished_ms: entry.finished,
      rest_until_ms: entry.restUntil,
      bracket: entry.stop,
      protect: entry.protect,
      risk_usd: entry.riskUsd,
      restored: false,
      trigger_mode: entry.trigger,
      on_exchange: entry.trigger === "exchange" && (entry.state === "armed" || entry.fired !== null),
      events: entry.events,
    };
  }
}
