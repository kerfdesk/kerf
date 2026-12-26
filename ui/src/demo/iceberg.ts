// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Icebergs on the sandbox's simulated core: one large order shown in slices. One visible slice
// rests at the price; the next goes out only once the last one is fully filled or final, so what
// filled never exceeds the total. The desk engine's rules and words, simplified like the rest of the
// simulator: an order is acknowledged at once, a plain limit at or through the market takes at the
// touch, and a stop cancels the slice at once. No DOM, erasable TypeScript only.

import type { EngineEvent, IcebergState, Timing } from "../types";

const MAX_VARIANCE_PCT = 50;
const MAX_WORKING = 16;
const FINISHED_KEEP = 12;
const EVENTS_KEEP = 60;
const MIN_ORDER_USD = 10;
/** a post-only slice the market is through is tried again this often */
const CROSSED_RETRY_MS = 1_000;

/** A market as an iceberg sees it. */
export interface IcebergQuote {
  coin: string;
  name: string;
  spot: boolean;
  base: string | null;
  bid: number;
  ask: number;
  /** price decimals, tick, lot decimals and lot */
  d: number;
  tick: number;
  szDecimals: number;
  lot: number;
}

/** What an iceberg needs of the simulated desk. */
export interface IcebergHost {
  now(): number;
  nextId(): number;
  /** refuses an unknown market */
  quote(coin: unknown): IcebergQuote;
  refuse(message: string): never;
  /** market data flows (no reconnect drill running) */
  live(): boolean;
  /** a number in [0, 1) from the simulated desk's own stream */
  random(): number;
  net(decide?: boolean): Timing;
  log(owner: string, kind: string, coin: string, detail: string, result: string, timing?: Timing, ok?: boolean): void;
  alert(level: "info" | "critical", coin: string, message: string): void;
  /** a taker fill at `px`, booked to the account */
  take(coin: string, isBuy: boolean, qty: number, px: number, owner: string): void;
  /** a resting order whose fills are booked and then reach `onFill`; its order id */
  rest(coin: string, isBuy: boolean, px: number, sz: number, owner: string, reduceOnly: boolean, onFill: (qty: number, px: number) => void): number;
  /** true while the order still rests (part of it may have filled) */
  resting(oid: number): boolean;
  cancel(oid: number, owner: string): void;
  /** the signed position on a market */
  position(coin: string): number;
  /** the free balance of the base token of a spot pair */
  spotTokens(coin: string): number;
  /** Tilt Guard: asked before an iceberg that is not reduce-only starts; refuses in the guard's words */
  gate?(coin: string, isBuy: boolean, size: number | null, notionalUsd: number | null): void;
}

interface Slice {
  sz: number;
  filled: number;
  oid: number | null;
}

interface SimIceberg {
  id: number;
  coin: string;
  isBuy: boolean;
  px: number;
  total: number;
  display: number;
  variance: number;
  tif: "alo" | "gtc";
  reduceOnly: boolean;
  filled: number;
  slices: number;
  slice: Slice | null;
  state: IcebergState;
  reason: string;
  retryAt: number | null;
  started: number;
  finished: number | null;
  events: EngineEvent[];
}

type Json = Record<string, unknown>;

const wire = (value: number, decimals: number): string => String(Number(value.toFixed(decimals)));
const OPEN: readonly IcebergState[] = ["working", "crossed", "stopping"];

export class SimIcebergs {
  private host: IcebergHost;
  private list: SimIceberg[] = [];

  constructor(host: IcebergHost) {
    this.host = host;
  }

  /** `/api/iceberg/*` */
  request(path: string, body: Json): unknown {
    switch (path) {
      case "/api/iceberg/start":
        return this.start(body);
      case "/api/iceberg/cancel": {
        const iceberg = this.list.find((i) => i.id === Number(body.id)) ?? this.host.refuse("no such iceberg");
        this.stop(iceberg, "canceled by the user");
        return { id: iceberg.id };
      }
      default:
        return this.host.refuse(`${path}: unknown request`);
    }
  }

  /** One tick of the simulated clock: the next slice goes out once the last one is done. */
  step() {
    const live = this.host.live();
    for (const iceberg of this.list) {
      if (!OPEN.includes(iceberg.state)) continue;
      const slice = iceberg.slice;
      if (slice) {
        // the slice is done once its order has left the book
        if (slice.oid !== null && !this.host.resting(slice.oid)) this.sliceDone(iceberg);
        continue;
      }
      if (!live) continue;
      if (iceberg.retryAt !== null && this.host.now() < iceberg.retryAt) continue;
      this.place(iceberg);
    }
    const finished = this.list.filter((i) => !OPEN.includes(i.state));
    if (finished.length > FINISHED_KEEP) {
      const drop = new Set(finished.slice(FINISHED_KEEP).map((i) => i.id));
      this.list = this.list.filter((i) => !drop.has(i.id));
    }
  }

  /** CANCEL ALL, FLATTEN ALL (every market) and cancel one market: how many icebergs stopped. */
  cancelAll(coin: string | null, why: string): number {
    let stopped = 0;
    for (const iceberg of this.list) {
      if (!OPEN.includes(iceberg.state) || (coin !== null && iceberg.coin !== coin)) continue;
      this.stop(iceberg, why);
      stopped += 1;
    }
    return stopped;
  }

  running(): number {
    return this.list.filter((i) => OPEN.includes(i.state)).length;
  }

  json(): Json[] {
    return this.list.map((i) => this.iceberg(i));
  }

  // starting

  private start(body: Json): Json {
    const { host } = this;
    const q = host.quote(body.coin);
    const isBuy = body.is_buy !== false;
    const rawPx = Number(body.px);
    if (!(Number.isFinite(rawPx) && rawPx > 0)) host.refuse("enter the price the iceberg rests at");
    for (const [name, sz] of [["total", body.total_sz], ["visible", body.display_sz]] as const) {
      if (!(Number.isFinite(Number(sz)) && Number(sz) > 0)) host.refuse(`enter the ${name} size`);
    }
    // on the grid, away from the market: a buy never rounds up, a sell never down
    const steps = rawPx / q.tick;
    const px = Number(((isBuy ? Math.floor(steps + 1e-9) : Math.ceil(steps - 1e-9)) * q.tick).toFixed(q.d));
    const tifName = body.tif == null ? "alo" : String(body.tif);
    if (tifName !== "alo" && tifName !== "gtc" && tifName !== "post-only" && tifName !== "limit") host.refuse(`unknown time in force '${tifName}' (alo or gtc)`);
    const tif = tifName === "gtc" || tifName === "limit" ? "gtc" : "alo";
    const reduceOnly = Boolean(body.reduce_only);
    const lots = (sz: number) => Number((Math.floor(sz / q.lot + 1e-9) * q.lot).toFixed(q.szDecimals));
    const total = lots(Number(body.total_sz));
    const display = lots(Number(body.display_sz));
    const variance = body.variance_pct == null ? 0 : Number(body.variance_pct);
    if (q.spot && reduceOnly) host.refuse("a spot pair has no reduce-only orders");
    if (!(total > 0) || !(display > 0)) host.refuse(`the ${total > 0 ? "visible" : "total"} size must be a positive multiple of ${wire(q.lot, q.szDecimals)}`);
    if (display > total) host.refuse("the visible size cannot be larger than the total");
    if (!(Number.isFinite(variance) && variance >= 0 && variance <= MAX_VARIANCE_PCT)) host.refuse(`the size variation must be between 0 and ${MAX_VARIANCE_PCT}%`);
    const smallest = display * (1 - variance / 100) * px;
    if (smallest < MIN_ORDER_USD) host.refuse(`a slice could be worth $${smallest.toFixed(2)}: every order needs at least $10, so raise the visible size or lower the variation`);
    if (this.running() >= MAX_WORKING) host.refuse(`${MAX_WORKING} icebergs are working already: stop one first`);
    if (!host.live()) host.refuse(`market data for ${q.name} is stale: start the iceberg once it recovers`);
    if (!reduceOnly) host.gate?.(q.coin, isBuy, total, total * px);
    if (q.spot && !isBuy && total > host.spotTokens(q.coin) + 1e-9) host.refuse(`${q.name}: ${wire(lots(host.spotTokens(q.coin)), q.szDecimals)} ${q.base} free and this iceberg sells ${wire(total, q.szDecimals)} - there is no short on spot`);
    const iceberg: SimIceberg = {
      id: host.nextId(),
      coin: q.coin,
      isBuy,
      px,
      total,
      display,
      variance,
      tif,
      reduceOnly,
      filled: 0,
      slices: 0,
      slice: null,
      state: "working",
      reason: "",
      retryAt: null,
      started: host.now(),
      finished: null,
      events: [],
    };
    this.list.unshift(iceberg);
    this.note(iceberg, "start", `started: ${isBuy ? "BUY" : "SELL"} ${wire(total, q.szDecimals)} ${q.name} at ${wire(px, q.d)}, ${wire(display, q.szDecimals)} shown at a time${variance > 0 ? ` (+-${variance}%)` : ""}, ${tif === "alo" ? "post-only" : "plain limit"}${reduceOnly ? ", reduce-only" : ""}`);
    this.place(iceberg);
    return { id: iceberg.id, px: wire(px, q.d), total_sz: wire(total, q.szDecimals), display_sz: wire(display, q.szDecimals) };
  }

  // the slices

  /** The next slice: the visible size varied by the setting, never more than what is left. */
  private nextSize(iceberg: SimIceberg, q: IcebergQuote): number {
    const left = Number((iceberg.total - iceberg.filled).toFixed(q.szDecimals));
    const varied = iceberg.display * (1 + ((this.host.random() * 2 - 1) * iceberg.variance) / 100);
    let sz = Number((Math.max(q.lot, Math.floor(varied / q.lot + 1e-9) * q.lot)).toFixed(q.szDecimals));
    // never leave a remainder too small to rest on its own
    if ((left - sz) * iceberg.px < MIN_ORDER_USD) sz = left;
    return Math.min(sz, left);
  }

  private place(iceberg: SimIceberg) {
    const { host } = this;
    const q = host.quote(iceberg.coin);
    let sz = this.nextSize(iceberg, q);
    if (iceberg.reduceOnly) {
      const position = host.position(q.coin);
      const closing = iceberg.isBuy ? position < 0 : position > 0;
      if (!closing) {
        this.finish(iceberg, "failed", `reduce-only: no ${iceberg.isBuy ? "short" : "long"} ${q.name} position to reduce`);
        return;
      }
      sz = Math.min(sz, Number(Math.abs(position).toFixed(q.szDecimals)));
    }
    const owner = `iceberg#${iceberg.id}`;
    const through = iceberg.isBuy ? iceberg.px >= q.ask : iceberg.px <= q.bid;
    const order = `${iceberg.isBuy ? "BUY" : "SELL"} ${wire(sz, q.szDecimals)} @ ${wire(iceberg.px, q.d)} ${iceberg.tif === "alo" ? "Alo" : "Gtc"}${iceberg.reduceOnly ? " reduce-only" : ""}`;
    if (through && iceberg.tif === "alo") {
      // refused: a post-only order never crosses. It is tried again until the market is back.
      if (iceberg.state !== "crossed") this.note(iceberg, "crossed", `the market is at ${wire(iceberg.px, q.d)}: a post-only slice would cross the book, tried again every second`);
      iceberg.state = "crossed";
      iceberg.retryAt = host.now() + CROSSED_RETRY_MS;
      host.log(owner, "place", q.coin, order, "rejected: would cross", host.net(true), false);
      return;
    }
    iceberg.state = "working";
    iceberg.retryAt = null;
    iceberg.slice = { sz, filled: 0, oid: null };
    const slice = iceberg.slice;
    if (through) {
      // a plain limit through the market takes what the touch offers, in full
      const touch = iceberg.isBuy ? q.ask : q.bid;
      host.log(owner, "place", q.coin, order, `filled ${wire(sz, q.szDecimals)} @ ${wire(touch, q.d)}`, host.net(true));
      this.note(iceberg, "place", `slice ${iceberg.slices + 1}: ${wire(sz, q.szDecimals)} @ ${wire(iceberg.px, q.d)} takes at the touch ${wire(touch, q.d)}`);
      host.take(q.coin, iceberg.isBuy, sz, touch, owner);
      this.filledSome(iceberg, slice, sz, touch, q);
      this.sliceDone(iceberg);
      return;
    }
    slice.oid = host.rest(q.coin, iceberg.isBuy, iceberg.px, sz, owner, iceberg.reduceOnly, (qty, at) => this.filledSome(iceberg, slice, qty, at, q));
    host.log(owner, "place", q.coin, order, `resting oid ${slice.oid}`, host.net(true));
    this.note(iceberg, "place", `slice ${iceberg.slices + 1}: ${wire(sz, q.szDecimals)} @ ${wire(iceberg.px, q.d)} rests`);
  }

  /** A fill of the slice on the book, never beyond the total. */
  private filledSome(iceberg: SimIceberg, slice: Slice, qty: number, px: number, q: IcebergQuote) {
    qty = Math.min(qty, Number((iceberg.total - iceberg.filled).toFixed(q.szDecimals)));
    if (!(qty > 0)) return;
    iceberg.filled = Number((iceberg.filled + qty).toFixed(q.szDecimals));
    slice.filled = Number((slice.filled + qty).toFixed(q.szDecimals));
    this.note(iceberg, "fill", `filled ${wire(qty, q.szDecimals)} @ ${wire(px, q.d)} (${wire(iceberg.filled, q.szDecimals)} of ${wire(iceberg.total, q.szDecimals)})`);
  }

  private sliceDone(iceberg: SimIceberg) {
    const q = this.host.quote(iceberg.coin);
    iceberg.slice = null;
    iceberg.slices += 1;
    if (iceberg.total - iceberg.filled < q.lot / 2) {
      this.finish(iceberg, "filled", `filled ${wire(iceberg.filled, q.szDecimals)} in ${iceberg.slices} slice${iceberg.slices === 1 ? "" : "s"}`);
    }
  }

  // stopping

  private stop(iceberg: SimIceberg, why: string) {
    if (!OPEN.includes(iceberg.state)) this.host.refuse("this iceberg is already finished");
    const slice = iceberg.slice;
    if (slice?.oid != null) this.host.cancel(slice.oid, `iceberg#${iceberg.id}`);
    iceberg.slice = null;
    this.finish(iceberg, "canceled", `${why}${iceberg.filled > 0 ? `: ${wire(iceberg.filled, this.host.quote(iceberg.coin).szDecimals)} of ${wire(iceberg.total, this.host.quote(iceberg.coin).szDecimals)} had filled` : ""}`);
  }

  private finish(iceberg: SimIceberg, state: IcebergState, reason: string) {
    iceberg.state = state;
    iceberg.reason = reason;
    iceberg.finished = this.host.now();
    iceberg.retryAt = null;
    this.note(iceberg, state === "failed" ? "failed" : state === "filled" ? "done" : "cancel", reason);
    if (state === "failed") this.host.alert("critical", iceberg.coin, `iceberg#${iceberg.id}: ${reason}`);
    else if (state === "filled") this.host.alert("info", iceberg.coin, `iceberg#${iceberg.id}: ${reason}`);
  }

  private note(iceberg: SimIceberg, kind: string, text: string) {
    iceberg.events.unshift({ t_ms: this.host.now(), kind, text, decide_us: null, sign_us: null, ack_ms: null });
    if (iceberg.events.length > EVENTS_KEEP) iceberg.events.length = EVENTS_KEEP;
  }

  private iceberg(iceberg: SimIceberg): Json {
    const q = this.host.quote(iceberg.coin);
    return {
      id: iceberg.id,
      coin: iceberg.coin,
      is_buy: iceberg.isBuy,
      px: wire(iceberg.px, q.d),
      total_sz: wire(iceberg.total, q.szDecimals),
      display_sz: wire(iceberg.display, q.szDecimals),
      variance_pct: iceberg.variance,
      tif: iceberg.tif === "alo" ? "post-only" : "limit",
      reduce_only: iceberg.reduceOnly,
      filled_sz: wire(iceberg.filled, q.szDecimals),
      progress: iceberg.total > 0 ? Math.min(1, iceberg.filled / iceberg.total) : 0,
      visible_sz: iceberg.slice ? wire(iceberg.slice.sz, q.szDecimals) : null,
      slices_done: iceberg.slices,
      state: iceberg.state,
      reason: iceberg.reason,
      started_ms: iceberg.started,
      finished_ms: iceberg.finished,
      events: iceberg.events,
    };
  }
}
