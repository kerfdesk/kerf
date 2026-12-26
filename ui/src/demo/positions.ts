// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the positions table and the bottom panel ask of the sandbox's simulated core: the passive
// chase close, Reverse, the bulk actions, the basket order and the stress test, and the risk
// numbers of every position (margin, ADL index and rank). The desk engine's rules and words,
// simplified like the rest of the simulator: an order that takes fills at the touch at once and in
// full, a reverse takes two short steps of simulated time, and the account is the paper one (a
// perps balance, no liquidation price, as on a paper session of the desk). No DOM, erasable
// TypeScript only.

import { basketSplit } from "../basket.ts";
import { MIN_ORDER_USD, sizeForUsd } from "../order.ts";
import type { EngineEvent, Timing } from "../types";

/** One simulated step of a reverse: the close, then the opposite order. */
const REVERSE_STEP_MS = 250;
const FINISHED_KEEP = 8;
const EVENTS_KEEP = 20;
const DEFAULT_ESCALATE_BPS = 30;
const DEFAULT_SLIPPAGE_BPS = 50;
const MAX_SLIPPAGE_BPS = 500;
const MIN_LEGS = 2;
const MAX_LEGS = 6;

/** A market as these requests see it. */
export interface PosQuote {
  coin: string;
  name: string;
  spot: boolean;
  base: string | null;
  bid: number;
  ask: number;
  /** the book's middle */
  mid: number;
  /** price decimals and tick, size decimals and lot */
  d: number;
  tick: number;
  szDecimals: number;
  lot: number;
  maxLeverage: number;
}

export interface PosHolding {
  coin: string;
  /** signed: positive long */
  szi: number;
  entry: number;
  realized: number;
}

/** A passive close the host started: a reduce-only Smart Maker. */
export interface CloseChase {
  id: number;
  filled(): number;
  /** how it ended; null while it works */
  over(): "done" | "canceled" | "failed" | null;
  stop(reason: string): void;
}

/** The distances of an exchange stop and take-profit from the entry, in percent. */
export interface StopDistances {
  stop_pct: number | null;
  tp_pct: number | null;
}

/** What these requests need of the simulated desk. */
export interface PositionsHost {
  now(): number;
  nextId(): number;
  /** refuses an unknown market too */
  quote(coin: unknown): PosQuote;
  refuse(message: string): never;
  /** market data flows (no reconnect drill running) */
  live(): boolean;
  net(decide?: boolean): Timing;
  log(owner: string, kind: string, coin: string, detail: string, result: string, timing?: Timing, ok?: boolean): void;
  positions(): PosHolding[];
  leverage(coin: string): { value: number; cross: boolean };
  /** collateral of the paper account, USD (a function while it can change: the unified profile's collateral is the spot USDC) */
  balance: number | (() => number);
  /** an IOC at the touch, booked at once */
  take(coin: string, isBuy: boolean, qty: number, owner: string, what: string): void;
  /** the positions table's own close of a share of a position */
  close(coin: string, fraction: number, maker: boolean): { ok: true; size: string } | { ok: false; why: string };
  closeChase(coin: string, isBuy: boolean, size: number): CloseChase;
  /** a Smart Maker for a basket leg: the id of its Smart Maker, or why it did not start */
  makerLeg(coin: string, isBuy: boolean, size: number): { ok: true; id: number } | { ok: false; why: string };
  stopDistances(coin: string): StopDistances | null;
  armStop(coin: string, stop: StopDistances, qty: number): void;
  /** coins that are a leg of a pair or a carry still running */
  pairLegs(): Set<string>;
  /** tokens of a spot market's base free to sell, and USDC free on spot */
  spotFree(coin: string): number;
  usdcFree(): number;
  /** Tilt Guard: asked before an order that opens or adds exposure; refuses in the guard's words */
  gate?(coin: string, isBuy: boolean, size: number | null, notionalUsd: number | null): void;
}

type Json = Record<string, unknown>;

const wire = (value: number, decimals: number): string => String(Number(value.toFixed(decimals)));

/**
 * The size a close of `fraction` of a position sends, or the refusal in the core's words (`close_size` and
 * `partial_close_allowed` of crates/kerf/src/core.rs): a share rounded down to the lot, a partial close under $10
 * refused, and a maker order under $10, the whole position included, which cannot rest.
 */
export function closeSizeOf(held: number, fraction: number, q: Pick<PosQuote, "lot" | "szDecimals">, px: number, maker: boolean, refuse: (message: string) => never): number {
  if (!(fraction > 0 && fraction <= 1)) refuse("close between 1% and 100% of the position");
  const all = Math.abs(held);
  let size = all;
  if (fraction < 1) {
    size = Number((Math.floor((all * fraction) / q.lot + 1e-9) * q.lot).toFixed(q.szDecimals));
    if (!(size > 0)) refuse("the position is too small to split - close 100%");
    if (size < all && size * px < MIN_ORDER_USD) refuse(`${(fraction * 100).toFixed(0)}% of this position is $${(size * px).toFixed(2)}: Hyperliquid refuses a partial close under $${MIN_ORDER_USD} - close 100% at market (allowed below $${MIN_ORDER_USD}) or a larger share`);
  }
  if (maker && size * px < MIN_ORDER_USD) refuse(`this close is $${(size * px).toFixed(2)}: a maker order under $${MIN_ORDER_USD} cannot rest on Hyperliquid - close 100% at market (allowed below $${MIN_ORDER_USD})`);
  return size;
}

// the math of hl_engines::stress, port for port

/** Half of the initial margin at the market's maximum leverage. */
export function maintenanceRate(maxLeverage: number): number {
  return 1 / (2 * Math.max(1, maxLeverage));
}

export interface StressInput {
  coin: string;
  /** signed: positive long */
  size: number;
  entry: number;
  mark: number;
  maxLeverage: number;
  cross: boolean;
  /** isolated: the margin the position holds, its unrealized P&L comes on top */
  margin: number | null;
}

export interface StressOutcome {
  coin: string;
  pnl_change_usd: number;
  notional_after_usd: number;
  isolated_equity_after_usd: number | null;
  liquidated: boolean;
}

export interface StressScenarioOut {
  shock_pct: number;
  pnl_change_usd: number;
  account_value_after_usd: number;
  cross_equity_after_usd: number;
  cross_maintenance_after_usd: number;
  cross_margin_ratio: number | null;
  cross_liquidated: boolean;
  positions: StressOutcome[];
}

export interface StressReportOut {
  account_value_usd: number;
  scenarios: StressScenarioOut[];
  cross_liquidation_shock_pct: number | null;
}

export const DEFAULT_SHOCKS = [-5, -10, -15, -25, 15];

/**
 * Every mark moved by the same percent. A position's P&L changes by size x mark x move; an account
 * (or an isolated position) is liquidated once its value is below the maintenance margin of what
 * it holds. Cross positions share the equity outside the isolated ones, an isolated one has its own
 * margin and cannot lose more than that. Both sides of "equity >= maintenance" are linear in the
 * move, so the move that liquidates the cross part is solved exactly.
 */
export function stressReport(accountValue: number, positions: readonly StressInput[], shocksPct: readonly number[]): StressReportOut {
  const upnl = (p: StressInput, shock: number) => p.size * (p.mark * (1 + shock) - p.entry);
  const isolatedNow = positions.filter((p) => !p.cross).reduce((sum, p) => sum + (p.margin ?? 0) + upnl(p, 0), 0);
  const crossNow = accountValue - isolatedNow;
  const scenario = (shockPct: number): StressScenarioOut => {
    const shock = shockPct / 100;
    let change = 0;
    let crossChange = 0;
    let crossMaintenance = 0;
    let isolatedAfter = 0;
    const outcomes: StressOutcome[] = positions.map((p) => {
      const delta = upnl(p, shock) - upnl(p, 0);
      const notional = Math.abs(p.size) * p.mark * (1 + shock);
      const maintenance = notional * maintenanceRate(p.maxLeverage);
      change += delta;
      let equity: number | null = null;
      let liquidated = false;
      if (p.cross) {
        crossChange += delta;
        crossMaintenance += maintenance;
      } else {
        equity = (p.margin ?? 0) + upnl(p, shock);
        // an isolated position cannot lose more than its own equity
        isolatedAfter += Math.max(0, equity);
        liquidated = equity < maintenance;
      }
      return { coin: p.coin, pnl_change_usd: delta, notional_after_usd: notional, isolated_equity_after_usd: equity, liquidated };
    });
    const crossEquity = crossNow + crossChange;
    const hasCross = positions.some((p) => p.cross);
    return {
      shock_pct: shockPct,
      pnl_change_usd: change,
      account_value_after_usd: crossEquity + isolatedAfter,
      cross_equity_after_usd: crossEquity,
      cross_maintenance_after_usd: crossMaintenance,
      cross_margin_ratio: hasCross && crossEquity > 0 ? crossMaintenance / crossEquity : null,
      cross_liquidated: hasCross && crossEquity < crossMaintenance,
      positions: outcomes,
    };
  };
  // equity(s) - maintenance(s) = (E0 - M0) + (A - M0) s, with A the signed notional
  const cross = positions.filter((p) => p.cross);
  const signed = cross.reduce((sum, p) => sum + p.size * p.mark, 0);
  const maintenance = cross.reduce((sum, p) => sum + Math.abs(p.size) * p.mark * maintenanceRate(p.maxLeverage), 0);
  const slope = signed - maintenance;
  let liquidation: number | null = null;
  if (cross.length > 0 && crossNow > maintenance && slope !== 0) {
    const s = -(crossNow - maintenance) / slope;
    if (s > -1) liquidation = s * 100;
  }
  return { account_value_usd: accountValue, scenarios: shocksPct.map(scenario), cross_liquidation_shock_pct: liquidation };
}

/**
 * Hyperliquid's auto-deleveraging index, `(mark / entry) x (notional / account value)`; a short's
 * price ratio is taken as `entry / mark`, so that it too grows with the profit. `profit` says
 * whether the position is in profit: only those are deleveraged.
 */
export function adlIndex(size: number, entry: number, mark: number, accountValue: number): { index: number; profit: boolean } | null {
  if (!(entry > 0 && mark > 0 && accountValue > 0) || size === 0) return null;
  const ratio = size > 0 ? mark / entry : entry / mark;
  return { index: (ratio * Math.abs(size) * mark) / accountValue, profit: ratio > 1 };
}

interface SimReverse {
  id: number;
  coin: string;
  wasLong: boolean;
  positionSz: number;
  keepStop: boolean;
  stop: StopDistances | null;
  closedSz: number;
  openedSz: number;
  state: "closing" | "opening" | "done" | "failed";
  reason: string;
  started: number;
  stepAt: number;
  events: EngineEvent[];
}

interface SimChaseClose {
  coin: string;
  long: boolean;
  size: number;
  escalateBps: number;
  /** the touch the close started at: the side an IOC would hit */
  ref: number;
  handle: CloseChase;
}

export class SimPositions {
  private host: PositionsHost;
  private reverses: SimReverse[] = [];
  private chaseCloses: SimChaseClose[] = [];

  constructor(host: PositionsHost) {
    this.host = host;
  }

  /** `/api/positions/chase-close`, `/reverse`, `/bulk`, `/stress` and `/api/basket` */
  request(path: string, body: Json): unknown {
    switch (path) {
      case "/api/positions/chase-close":
        return this.chaseClose(body);
      case "/api/positions/reverse":
        return this.reverse(body);
      case "/api/positions/bulk":
        return this.bulk(body);
      case "/api/positions/stress":
        return this.stress(body);
      case "/api/basket":
        return this.basket(body);
      default:
        return this.host.refuse(`${path}: unknown request`);
    }
  }

  /** One tick of the simulated clock: reverses take their steps, passive closes watch the book. */
  step() {
    if (!this.host.live()) return;
    const now = this.host.now();
    for (const reverse of this.reverses) {
      if ((reverse.state === "closing" || reverse.state === "opening") && now >= reverse.stepAt) this.advance(reverse, now);
    }
    for (const close of [...this.chaseCloses]) this.watch(close);
  }

  /** CANCEL ALL, or one market: reverses that have not opened yet stop. Returns how many. */
  cancelAll(coin: string | null, reason: string): number {
    let stopped = 0;
    for (const reverse of this.reverses) {
      if ((reverse.state !== "closing" && reverse.state !== "opening") || (coin !== null && reverse.coin !== coin)) continue;
      this.finish(reverse, "failed", reason);
      stopped += 1;
    }
    return stopped;
  }

  /** A passive close (a chase close, or a CHASE EXIT the host started) is working on this market. */
  passiveCloseOn(coin: string): boolean {
    return this.chaseCloses.some((c) => c.coin === coin && c.handle.over() === null);
  }

  running(): number {
    return this.reverses.filter((r) => r.state === "closing" || r.state === "opening").length + this.chaseCloses.length;
  }

  // the risk numbers

  /** The account's value: the paper perps balance with what the open positions have realized and gained. */
  accountValue(): number {
    return this.host.positions().reduce((sum, p) => sum + p.realized + (this.host.quote(p.coin).mid - p.entry) * p.szi, typeof this.host.balance === "function" ? this.host.balance() : this.host.balance);
  }

  /** The fields every position of the table gains, by market: margin, leverage, margin mode, ADL index and rank. */
  risk(): Map<string, Json> {
    const out = new Map<string, Json>();
    const holdings = this.host.positions();
    if (holdings.length === 0) return out;
    const value = this.accountValue();
    const ranked: { coin: string; index: number }[] = [];
    for (const p of holdings) {
      const q = this.host.quote(p.coin);
      const leverage = this.host.leverage(p.coin);
      const adl = adlIndex(p.szi, p.entry, q.mid, value);
      if (adl?.profit) ranked.push({ coin: p.coin, index: adl.index });
      out.set(p.coin, {
        margin_used: (Math.abs(p.szi) * q.mid) / Math.max(1, leverage.value),
        liquidation_px: null,
        leverage: leverage.value,
        cross: leverage.cross,
        adl_index: adl?.index ?? null,
        adl_rank: null,
      });
    }
    ranked.sort((a, b) => b.index - a.index);
    ranked.forEach((row, i) => {
      const fields = out.get(row.coin);
      if (fields) fields.adl_rank = i + 1;
    });
    return out;
  }

  reversesJson(): Json[] {
    return this.reverses.map((r) => {
      const q = this.host.quote(r.coin);
      return {
        id: r.id,
        coin: r.coin,
        was_long: r.wasLong,
        position_sz: wire(r.positionSz, q.szDecimals),
        closed_sz: wire(r.closedSz, q.szDecimals),
        opened_sz: wire(r.openedSz, q.szDecimals),
        state: r.state,
        reason: r.reason,
        started_ms: r.started,
        events: r.events,
      };
    });
  }

  // the passive close

  private lots(q: PosQuote, size: number): number {
    return Number((Math.floor(size / q.lot + 1e-9) * q.lot).toFixed(q.szDecimals));
  }

  private working(coin: string): string | null {
    if (this.reverses.some((r) => r.coin === coin && (r.state === "closing" || r.state === "opening"))) return "a reverse is working on it";
    if (this.chaseCloses.some((c) => c.coin === coin && c.handle.over() === null)) return "a passive close is working on it";
    return null;
  }

  private position(q: PosQuote): PosHolding {
    return this.host.positions().find((p) => p.coin === q.coin) ?? this.host.refuse("no position on this market");
  }

  private chaseClose(body: Json): unknown {
    const q = this.host.quote(body.coin);
    const pos = this.position(q);
    const fraction = Number(body.fraction);
    const escalate = body.escalate_bps === undefined || body.escalate_bps === null ? DEFAULT_ESCALATE_BPS : Number(body.escalate_bps);
    if (!(escalate >= 2 && escalate <= 500)) this.host.refuse("the escalation is 2 to 500 bps against the position");
    const busy = this.working(q.coin);
    if (busy) this.host.refuse(`${q.name}: ${busy}`);
    const size = closeSizeOf(pos.szi, fraction, q, pos.szi > 0 ? q.ask : q.bid, true, (message) => this.host.refuse(message));
    const long = pos.szi > 0;
    const handle = this.host.closeChase(q.coin, !long, size);
    this.chaseCloses.push({ coin: q.coin, long, size, escalateBps: escalate, ref: long ? q.bid : q.ask, handle });
    return { id: handle.id, size: wire(size, q.szDecimals), escalate_bps: escalate };
  }

  /** A passive close watches the touch: once it has run its bps against the position the rest goes as a reduce-only IOC. */
  private watch(close: SimChaseClose) {
    const drop = () => void (this.chaseCloses = this.chaseCloses.filter((c) => c !== close));
    if (close.handle.over() !== null) return drop();
    const q = this.host.quote(close.coin);
    const pos = this.host.positions().find((p) => p.coin === close.coin);
    if (!pos || pos.szi > 0 !== close.long) {
      close.handle.stop("the position is gone");
      return drop();
    }
    const touch = close.long ? q.bid : q.ask;
    const against = (close.long ? close.ref - touch : touch - close.ref) / close.ref;
    if (against * 10_000 < close.escalateBps) return;
    const left = this.lots(q, Math.min(close.size - close.handle.filled(), Math.abs(pos.szi)));
    close.handle.stop(`escalated: the book ran ${close.escalateBps} bps against the position`);
    if (left >= q.lot / 2) {
      this.host.log(`chase#${close.handle.id}`, "escalate", q.coin, `passive close escalated: ${wire(left, q.szDecimals)} as a reduce-only IOC`, "sent", this.host.net(true));
      this.host.take(q.coin, !close.long, left, `chase#${close.handle.id}`, "reduce-only");
    }
    drop();
  }

  // reverse

  private note(reverse: SimReverse, kind: string, text: string, timing: Timing = this.host.net(true)) {
    reverse.events.unshift({ t_ms: this.host.now(), kind, text, ...timing });
    if (reverse.events.length > EVENTS_KEEP) reverse.events.length = EVENTS_KEEP;
  }

  private reverse(body: Json): unknown {
    const q = this.host.quote(body.coin);
    if (q.spot) this.host.refuse(`reversing a position: ${q.name} is a spot market`);
    const pos = this.position(q);
    const slippage = body.slippage_bps === undefined || body.slippage_bps === null ? DEFAULT_SLIPPAGE_BPS : Number(body.slippage_bps);
    if (!(slippage > 0 && slippage <= MAX_SLIPPAGE_BPS)) this.host.refuse(`the slippage cap must be above 0 and at most ${MAX_SLIPPAGE_BPS} bps`);
    const busy = this.working(q.coin);
    if (busy) this.host.refuse(`${q.name}: ${busy}`);
    // a reverse closes and then opens the same size the other way: the second half is an entry
    this.host.gate?.(q.coin, pos.szi < 0, null, Math.abs(pos.szi) * q.mid);
    const keep = body.keep_stop === true;
    const stop = keep ? this.host.stopDistances(q.coin) : null;
    const reverse: SimReverse = {
      id: this.host.nextId(),
      coin: q.coin,
      wasLong: pos.szi > 0,
      positionSz: Math.abs(pos.szi),
      keepStop: keep,
      stop,
      closedSz: 0,
      openedSz: 0,
      state: "closing",
      reason: "",
      started: this.host.now(),
      stepAt: this.host.now() + REVERSE_STEP_MS,
      events: [],
    };
    this.reverses.unshift(reverse);
    const side = reverse.wasLong ? "long" : "short";
    this.note(reverse, "start", `reverse the ${side} ${wire(reverse.positionSz, q.szDecimals)} ${q.name}: a reduce-only IOC within ${slippage} bps of the touch, then the other side`);
    this.host.log(`reverse#${reverse.id}`, "reverse", q.coin, `REVERSE the ${side} ${wire(reverse.positionSz, q.szDecimals)} ${q.name} (IOC within ${slippage} bps${keep ? ", exchange stop kept" : ""})`, "sent", this.host.net(true));
    return { id: reverse.id, stop_carried: stop !== null };
  }

  private finish(reverse: SimReverse, state: "done" | "failed", reason: string) {
    reverse.state = state;
    reverse.reason = reason;
    this.note(reverse, state === "done" ? "done" : "failed", reason || "done");
    const finished = this.reverses.filter((r) => r.state === "done" || r.state === "failed");
    for (const old of finished.slice(FINISHED_KEEP)) this.reverses = this.reverses.filter((r) => r !== old);
  }

  private advance(reverse: SimReverse, now: number) {
    const q = this.host.quote(reverse.coin);
    const owner = `reverse#${reverse.id}`;
    // both orders are on the same side: selling closes a long and opens a short, buying the other way
    const isBuy = !reverse.wasLong;
    if (reverse.state === "closing") {
      const pos = this.host.positions().find((p) => p.coin === reverse.coin);
      if (!pos || pos.szi > 0 !== reverse.wasLong) {
        this.finish(reverse, "failed", "the position is gone: nothing was closed");
        return;
      }
      const size = Math.min(reverse.positionSz, Math.abs(pos.szi));
      this.host.take(reverse.coin, isBuy, size, owner, "reduce-only");
      reverse.closedSz = size;
      this.note(reverse, "fill", `closed ${wire(size, q.szDecimals)} at the touch`);
      if (size * q.mid < MIN_ORDER_USD) {
        this.finish(reverse, "done", `$${(size * q.mid).toFixed(2)} is under the $${MIN_ORDER_USD} minimum: not reopened`);
        return;
      }
      reverse.state = "opening";
      reverse.stepAt = now + REVERSE_STEP_MS;
      return;
    }
    this.host.take(reverse.coin, isBuy, reverse.closedSz, owner, "");
    reverse.openedSz = reverse.closedSz;
    this.note(reverse, "fill", `opened ${wire(reverse.openedSz, q.szDecimals)} on the other side`);
    if (reverse.keepStop && reverse.stop) {
      this.host.armStop(reverse.coin, reverse.stop, reverse.openedSz);
      this.finish(reverse, "done", "exchange stop moved to the new side");
    } else {
      this.finish(reverse, "done", reverse.keepStop ? "there was no exchange stop to move" : "");
    }
  }

  // bulk

  private blocker(coin: string, legs: Set<string>): string | null {
    if (legs.has(coin)) return "a leg of a running pair: closing it alone would unhedge the other leg - close the pair from its card";
    return this.working(coin);
  }

  private bulk(body: Json): unknown {
    const action = body.action;
    if (action !== "close_losers" && action !== "close_winners" && action !== "trim") this.host.refuse("bulk action: close_losers, close_winners or trim");
    let fraction = 1;
    if (action === "trim") {
      if (body.fraction === undefined || body.fraction === null) this.host.refuse("trim: give the share of every position to close");
      fraction = Number(body.fraction);
      if (!(fraction > 0 && fraction < 1)) this.host.refuse("trim closes a share between 0 and 100% of every position (all of it is FLATTEN ALL)");
    }
    const maker = body.maker === true;
    const legs = this.host.pairLegs();
    const closed: Json[] = [];
    const skipped: Json[] = [];
    for (const p of this.host.positions()) {
      if (p.szi === 0) continue;
      const q = this.host.quote(p.coin);
      const upnl = (q.mid - p.entry) * p.szi;
      const picked = action === "trim" || (action === "close_losers" ? upnl < 0 : upnl > 0);
      if (!picked) continue;
      const why = this.blocker(p.coin, legs);
      if (why) {
        skipped.push({ coin: p.coin, name: q.name, why });
        continue;
      }
      const done = this.host.close(p.coin, fraction, maker);
      if (done.ok) closed.push({ coin: p.coin, name: q.name, upnl, result: { size: done.size } });
      else skipped.push({ coin: p.coin, name: q.name, why: done.why });
    }
    const label = action === "close_losers" ? "close losers" : action === "close_winners" ? "close winners" : `trim ${Math.round(fraction * 100)}%`;
    this.host.log("manual", "bulk", "", `${label}: ${closed.length} position${closed.length === 1 ? "" : "s"} closing${maker ? " as a maker" : " at market"}, ${skipped.length} left alone`, "sent");
    return { action: label, closed, skipped };
  }

  // stress

  private stress(body: Json): unknown {
    const shocks = body.shocks_pct === undefined || body.shocks_pct === null ? DEFAULT_SHOCKS : body.shocks_pct;
    if (!Array.isArray(shocks) || shocks.length === 0 || shocks.length > 12) this.host.refuse("1 to 12 scenarios");
    for (const shock of shocks as unknown[]) {
      const value = Number(shock);
      if (!(Number.isFinite(value) && value > -100 && value <= 1000)) this.host.refuse(`${String(shock)}%: a move of every mark between -100% and +1000%`);
    }
    const book: StressInput[] = [];
    const sources: Json[] = [];
    for (const p of this.host.positions()) {
      if (p.szi === 0) continue;
      const q = this.host.quote(p.coin);
      const leverage = this.host.leverage(p.coin);
      const margin = leverage.cross ? null : (Math.abs(p.szi) * p.entry) / Math.max(1, leverage.value);
      sources.push({ coin: p.coin, name: q.name, cross: leverage.cross, margin, margin_from: leverage.cross ? "cross" : "the notional at entry over the leverage", max_leverage: Math.max(1, q.maxLeverage) });
      book.push({ coin: p.coin, size: p.szi, entry: p.entry, mark: q.mid, maxLeverage: Math.max(1, q.maxLeverage), cross: leverage.cross, margin });
    }
    const report = stressReport(this.accountValue(), book, (shocks as unknown[]).map(Number));
    return { ...report, positions: sources, maintenance_rule: "half of the initial margin at the market's maximum leverage" };
  }

  // basket

  private basket(body: Json): unknown {
    const legs = Array.isArray(body.legs) ? (body.legs as Json[]) : [];
    if (legs.length < MIN_LEGS || legs.length > MAX_LEGS) this.host.refuse(`a basket has ${MIN_LEGS} to ${MAX_LEGS} legs, this one ${legs.length}`);
    const seen = new Set<string>();
    const weights = legs.map((leg) => (leg.weight === undefined || leg.weight === null ? 1 : Number(leg.weight)));
    legs.forEach((leg, i) => {
      const q = this.host.quote(leg.coin);
      if (seen.has(q.coin)) this.host.refuse(`${q.name} is in the basket twice`);
      seen.add(q.coin);
      if (!(weights[i] > 0 && Number.isFinite(weights[i]))) this.host.refuse(`${q.name}: a weight is a positive number`);
    });
    const total = Number(body.total_usd);
    if (!(total > 0 && Number.isFinite(total))) this.host.refuse("enter the basket's total in USD");
    const slippage = body.slippage_bps === undefined || body.slippage_bps === null ? DEFAULT_SLIPPAGE_BPS : Number(body.slippage_bps);
    if (!(slippage >= 1 && slippage <= MAX_SLIPPAGE_BPS)) this.host.refuse(`the slippage cap is 1 to ${MAX_SLIPPAGE_BPS} bps`);
    const maker = body.maker === true;
    const split = basketSplit(weights, total);
    // every leg is checked before the first order goes
    let usdcNeeded = 0;
    const planned = legs.map((leg, i) => {
      const q = this.host.quote(leg.coin);
      const isBuy = leg.is_buy !== false;
      if (!this.host.live()) this.host.refuse(`${q.name}: market data is stale`);
      const usd = split[i];
      const size = sizeForUsd(usd, q.mid, q.szDecimals);
      if (usd < MIN_ORDER_USD || size === 0) this.host.refuse(`${q.name}: $${usd.toFixed(2)} of the basket is below the $${MIN_ORDER_USD} minimum order`);
      this.host.gate?.(q.coin, isBuy, size, usd);
      if (q.spot && !isBuy) {
        const free = this.host.spotFree(q.coin);
        if (size > free + 1e-9) this.host.refuse(`${q.name}: ${wire(free, q.szDecimals)} free and this leg sells ${wire(size, q.szDecimals)} - there is no short on spot`);
      }
      if (q.spot && isBuy) usdcNeeded += size * q.ask;
      const bound = isBuy ? q.ask * (1 + slippage / 10_000) : q.bid * (1 - slippage / 10_000);
      const limit = Number((Math[isBuy ? "ceil" : "floor"](bound / q.tick - 1e-9) * q.tick).toFixed(q.d));
      return { q, isBuy, usd, size, limit };
    });
    if (usdcNeeded > this.host.usdcFree()) this.host.refuse(`not enough USDC on spot: $${this.host.usdcFree().toFixed(2)} free, the spot buys of this basket need $${usdcNeeded.toFixed(2)}`);
    const sent = planned.map(({ q, isBuy, usd, size, limit }) => {
      const row: Json = { coin: q.coin, name: q.name, is_buy: isBuy, usd, size: wire(size, q.szDecimals) };
      if (maker) {
        const started = this.host.makerLeg(q.coin, isBuy, size);
        if (started.ok) row.id = started.id;
        else row.error = started.why;
      } else {
        this.host.take(q.coin, isBuy, size, "manual", "basket");
        row.limit_px = wire(limit, q.d);
      }
      return row;
    });
    this.host.log("manual", "basket", "", `basket of ${sent.length} legs, $${total.toFixed(2)}${maker ? " - a Smart Maker on each" : ` - an IOC on each within ${slippage} bps`}`, "sent");
    return { legs: sent };
  }
}
