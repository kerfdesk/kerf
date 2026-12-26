// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's side of the BOTS mode: the desk's bot routes on the simulated core - `GET /api/bots/state` with five bots as the
// design draws them (a bot stopped by its day loss, one silent with a position, one in REPLAY with refusals, one just moved, one
// waiting for its first request), and what a person does to them (stop, resume, move, options, remove). Nothing trades: the
// numbers are the design's, the clock is the sandbox's. `?bots=empty` starts with no bot.

import type { BotsHost } from "./bots";
import { exactCoins } from "./markets.ts";

type Json = Record<string, any>;

const LIMITS = {
  max_position_usd: 1000,
  max_total_usd: 3000,
  max_day_loss_usd: 100,
  day_loss: "cancel",
  capital_usd: 0,
  max_price_bps: 200,
  max_orders_min: 60,
  hours: [],
  hours_end: "stay",
  silence_s: 60,
  silence: "cancel",
};

/** What keeps a bot in its world, in the desk's words (`bot_held.rs`). */
function heldOf(state: Json): {
  left: string | null;
  way_out: string;
  orders: number;
  opening: number;
  positions: string[];
} {
  const held = state.markets
    .filter((m: Json) => Number(m.position) !== 0)
    .map((m: Json) => m.coin);
  const many = (n: number, one: string) =>
    n === 0 ? [] : [`${n} ${one}${n === 1 ? "" : "s"}`];
  const left = [
    ...many(state.open_orders, "resting order"),
    ...many(held.length, "position").map((w) => `${w} (${held.join(", ")})`),
  ].join(", ");
  const press = held.length ? "Stop and close" : "Stop, cancel all";
  return {
    left: left || null,
    way_out: `press ${press} on its card in Bots (F8)`,
    orders: state.open_orders,
    opening: state.open_orders,
    positions: held,
  };
}

function items(
  red: number[],
  failed: Record<number, Json[]>,
  minutes: { paper: number; replay: number },
): Json[] {
  const what = [
    "worked with chaos on: 60 min in PAPER and 60 min in REPLAY, and met each situation",
    "after each 429 waited at least 1 s, asked no faster than before it and went on; after a drop subscribed again within 30 s",
    "no order sent twice after a lost or late answer",
    "no refusal by its limits while Chaos was on",
    "its limits are set, or NO LIMITS is chosen; and it is read that a position without an exchange stop is not protected when this machine stops",
    "LIVE run-in: its first 20 fills at orders of $50 at most",
  ];
  return what.map((w, i) => ({
    n: i + 1,
    ok: !red.includes(i + 1),
    what: w,
    failed: failed[i + 1] ?? [],
    paper_min: minutes.paper,
    replay_min: minutes.replay,
  }));
}

// the demo's flow: the bots at work send an order or a cancel, get a fill, now and then a refusal; made up, as the DEMO mark says
const PACE: Record<number, number> = { 2: 7_000, 3: 1_600 };
// `&flow=N` in the address: N events a second on one bot (0: none), for measuring the screen
const RATE =
  typeof location === "undefined"
    ? null
    : new URLSearchParams(location.search).get("flow");
// the demo's clients and what the door measured of them; made up, as the DEMO mark says
const CLIENTS: Record<number, string> = {
  1: "Freqtrade 2026.11",
  2: "CCXT 4.5.98",
  3: "python-sdk 0.24.1",
  4: "TS SDK 0.33.3",
  5: "CCXT 4.5.98",
};
function gateOf(id: number, heard: number | null): Json {
  // the first one is stopped: it sends nothing
  const om = [0, 0, 14, 41, 3, 0][id] ?? 0;
  return {
    client: CLIENTS[id] ?? null,
    orders_min: om,
    weight_min: om * 2 + (heard === null ? 0 : 20),
    p50_ms: heard === null ? null : 180 + id * 20,
    p95_ms: heard === null ? null : 380 + id * 35,
    last_ms: heard,
    reconnects: id === 2 ? 1 : 0,
  };
}

/** the demo bot's resting orders, two levels a side around the market's mid */
function ordersOf(
  id: number,
  coin: string,
  mid: number | null,
  now: number,
): Json[] {
  if (!mid || id === 5 || id === 4) return [];
  const step = mid * 0.00004 * id;
  // an order of a few thousand dollars, as its fills are (`flowOf`)
  const sz = sizeOf(1_600 + 800 * id, mid);
  return [-2, -1, 1, 2].map((k) => ({
    oid: 640_000_000_000 + id * 10 + k + 2,
    coin,
    buy: k < 0,
    px: String(Number((mid + k * step).toPrecision(6))),
    sz,
    t_ms: now - 30_000 * (id + Math.abs(k)),
  }));
}

/**
 * What the demo's closing fills made, in bps of what they closed, after fees: mostly small gains, a loss now and then. A drawn bot's fill
 * is $2,000 to $5,600, so a result is $1 to $11: what a quoting bot makes on a fill (owner 23.12: "+$3.27" on a fill of $15 is true for
 * nobody who trades).
 */
const MADE_BPS = [9, 6, -5, 14, 7, 20, -8, 12];
/** the made-up result of the seeded bot's fill `seq`, when it closes `worth` dollars of a position */
const madeDemo = (seq: number, id: number, worth: number): number => round((worth * MADE_BPS[(((Math.floor(seq / 8) * 5 + id) % 8) + 8) % 8]) / 10_000, 2);
/** the dollars of a drawn bot's fill, by its number: $2,000, $3,200, $4,400, $5,600 */
const fillUsd = (k: number): number => 2_000 + 1_200 * (((k % 4) + 4) % 4);
/** `usd` at `px` as a size of three figures: 27.9 SOL, 1.6 ETH, 0.0533 BTC */
const sizeOf = (usd: number, px: number): string => String(Number((usd / px).toPrecision(3)));

/** Hyperliquid's base fees as parts of a fill's worth: what the sandbox takes from its made-up fills. */
const FEE = { maker: 0.00015, taker: 0.00045 };
/** the part of a seeded bot's volume it made as maker before the page opened */
const MAKER_SHARE = [0, 0.35, 0.94, 0.9, 0.6, 0];

/**
 * What a sandbox bot's fills add up to. The row's Position, Today, Fills, maker share and Cost are counted from the same made-up events
 * that its journal and Orders in flight show (newcomer 23.12: the journal had "ETH sell filled" beside "flat", "0 fills" and "no fills yet").
 */
interface Tally {
  pos: number;
  /** the average price of what is held, for a bot made in the sandbox: its results are counted from its prices */
  entry: number | null;
  /** a seeded bot: the position it had as the page opened. Its fills buy under it and sell over it, and what a close made is made up */
  home: number | null;
  day: number;
  fee: number;
  fills: number;
  volume: number;
  maker: number;
  /** when the first fill counted here was: the 30 s markout is measured from it */
  first: number | null;
}

const round = (v: number, places: number): number => Math.round(v * 10 ** places) / 10 ** places;

function flowOf(
  id: number,
  coin: string,
  now: number,
  mid: number | null = null,
): Json[] {
  const every =
    RATE === null
      ? PACE[id]
      : Number(RATE) > 0 && id === 3
        ? 1_000 / Number(RATE)
        : 0;
  if (!every) return [];
  const out: Json[] = [];
  const last = Math.floor(now / every);
  for (let k = last - 11; k <= last; k++) {
    const at = k * every + ((id * 137) % every);
    if (at > now) continue;
    const r = (k * 7 + id) % 10;
    const kind =
      r < 5 ? "order" : r < 8 ? "fill" : r < 9 ? "cancel" : "refusal";
    const buy = k % 2 === 0;
    const px = mid
      ? {
          px: String(
            Number(
              (mid * (1 + (buy ? -1 : 1) * 0.0002 * (1 + (k % 3)))).toPrecision(
                6,
              ),
            ),
          ),
          sz: sizeOf(fillUsd(k), mid),
        }
      : null;
    out.push({
      seq: k * 8 + id,
      at_ms: at,
      kind,
      coin,
      buy,
      ...(kind === "refusal" ? { rule: "max_order" } : (px ?? {})),
      // three fills of four closed something: what each made after its fee, as the desk tells it (`pnl`); the fourth only opened. This is
      // what the list starts with; a fill that comes while the page is open closes or opens by the bot's position (`SimBotsDesk.count`)
      ...(kind === "fill" ? { maker: k % 5 !== 0, ...(px && k % 4 !== 2 ? { pnl: madeDemo(k * 8 + id, id, Number(px.px) * Number(px.sz)) } : {}) } : {}),
    });
  }
  return out;
}

// the demo's day, every ten minutes since 00:00 UTC, ending at the bot's PnL of the day
function sparkOf(pnl: number, id: number, now: number): [number, number][] {
  if (!pnl) return [];
  const day = now - (now % 86_400_000);
  const out: [number, number][] = [];
  for (let t = day; t <= now; t += 600_000) {
    const f = (t - day) / Math.max(1, now - day);
    out.push([
      t,
      Math.round(
        (pnl * f + Math.sin(f * 9 + id) * Math.abs(pnl) * 0.15 * (1 - f)) * 100,
      ) / 100,
    ]);
  }
  out.push([now - (now % 60_000), pnl]);
  return out;
}

/** A bot as the desk's state has it, with nothing done yet: what `over` and `state` say takes the place of these values. */
function botOf(now: number, id: number, name: string, over: Json, state: Json): Json {
  return {
    id,
    name,
    mode: "paper",
    tape: null,
    coins: ["ETH"],
    max_order_usd: 200,
    max_leverage: 3,
    strip_builder: false,
    limits: { ...LIMITS },
    builder: null,
    created_ms: now - 86_400_000,
    world_epoch: 0,
    chaos: true,
    ack_host_risk: true,
    run_in: false,
    latency: "laptop",
    ws: { connections: 0, subscriptions: 0 },
    ...over,
    state: {
      limits: { ...LIMITS },
      orders_min: 0,
      open_orders: 0,
      open_now: true,
      markets: [],
      refused: {},
      heard_ms: now - 2_000,
      now_ms: now,
      paused: false,
      events: [],
      costs: null,
      day: {
        pnl_usd: 0,
        fee_usd: 0,
        funding_usd: 0,
        lost_usd: 0,
        stopped: false,
        all_pnl_usd: 0,
      },
      insurance: {
        armed: false,
        until_ms: null,
        why: "the dead man's switch is off in the desk (it cancels every order of the account, so a person turns it on)",
      },
      ...state,
    },
  };
}

/** A bot made in the sandbox (Connect a bot): there is no program behind its address, so the sandbox plays one. */
interface Born {
  at: number;
  /** KERF's own sample bot: it starts at once and quotes both sides */
  sample: boolean;
  /** the sample's run, 0 the first: the events of a later run have later numbers, as on the desk */
  run?: number;
  /** where a bot of all markets sends its first order: a market the account does not hold (the desk refuses a bot beside a person) */
  coin?: string;
}

/** The markets a sandbox bot that may trade them all tries, in this order. */
const FIRST_MARKETS = ["ETH", "BTC", "SOL", "HYPE"];

/** How long after it is made a sandbox bot asks its first question, and places its first order. */
const HEARD_AFTER = { bot: 6_000, sample: 1_500 };
const ORDER_AFTER = { bot: 9_000, sample: 3_000 };
/** The sample bot's name, as the desk gives it: what it does and where. The word "sample" is its mark in the list, not its name. */
export const SAMPLE_NAME = "quoter-eth";
const SAMPLE_MS = 600_000;

export class SimBotsDesk {
  private bots: Json[] = [];
  private seeded = false;
  private journal = new Map<number, Json[]>();
  private born = new Map<number, Born>();
  private tallies = new Map<number, Tally>();
  /**
   * Each event as it was first told: it keeps its side, its price and its result while the market moves on (newcomer 23.12: a line of the
   * journal changed its price under an old time, because the event was made again from the mid of each look).
   */
  private pins = new Map<string, Json>();
  /**
   * The receipts of a bot's last fills, newest first, as the desk writes them into a bot's events (`fill_receipt`). The list of a bot is
   * its last dozen events: without its receipt a fill would leave the journal after a few seconds, and Activity's first choice (fills and
   * refusals) would be empty beside a card that counts them.
   */
  private receipts = new Map<number, Json[]>();

  private host: BotsHost;
  private empty: boolean;
  // no parameter properties: the tests load this file with Node's type stripping
  /**
   * When this desk began. What a seeded bot's list holds up to then is in its row's figures already; every fill after it is counted,
   * whenever the page first asks: the figures at a moment are the same whether the page asked a second earlier or not.
   */
  private since: number | null = null;

  constructor(host: BotsHost, empty = false) {
    this.host = host;
    this.empty = empty;
    // a host that has no clock yet (the sandbox's first, empty desk is made before its clock) begins at the first request
    const at = host.now();
    if (Number.isFinite(at)) this.since = at;
  }

  handles(method: string, path: string): boolean {
    if (path === "/api/bots/state") return method === "GET";
    // Connect a bot: a bot made here joins the list, waits, and then trades as a program behind its address would
    if (path === "/api/bots" || path === "/api/bots/sample") return method === "POST";
    return (
      /^\/api\/bots\/\d+(\/(stop|resume|world|options|name|checklist\/reset|token))?$/.test(
        path,
      ) && method !== "GET"
    );
  }

  /** The bot's figures. A seeded bot starts from what its row says, and the events its list starts with are in those figures already. */
  private tally(b: Json, starts: Json[] = []): Tally {
    const had = this.tallies.get(b.id);
    if (had) return had;
    const m = b.state.markets[0];
    const volume = Number(b.state.costs?.volume_usd ?? 0);
    const t: Tally = {
      pos: Number(m?.position ?? 0),
      entry: null,
      home: this.born.has(b.id) ? null : Number(m?.position ?? 0),
      day: Number(b.state.day.pnl_usd ?? 0),
      fee: Number(b.state.day.fee_usd ?? 0),
      fills: Number(b.state.costs?.fills ?? 0),
      volume,
      maker: volume * (MAKER_SHARE[b.id] ?? 0),
      first: null,
    };
    this.tallies.set(b.id, t);
    for (const p of starts) this.pins.set(`${b.id}:${p.seq}`, p);
    return t;
  }

  /** An event as the page is told it: as it was first told, and a fill counted once into the bot's figures. */
  private told(b: Json, p: Json, mid: number | null): Json {
    const key = `${b.id}:${p.seq}`;
    const kept = this.pins.get(key);
    if (kept) return kept;
    const out = p.kind === "fill" ? this.count(this.tally(b), p, mid) : p;
    this.pins.set(key, out);
    if (p.kind === "fill" && out.px)
      this.receipts.set(
        b.id,
        [
          { event: "fill_receipt", at_ms: out.at_ms, time: out.at_ms, tid: out.seq, oid: 660_000_000_000 + b.id * 1_000_000 + (Number(out.seq) % 1_000_000), coin: out.coin, side: out.buy ? "B" : "A", px: out.px, sz: Number(out.sz), liquidity: out.maker ? "maker" : "taker", fee_bps: out.maker ? 1.5 : 4.5 },
          ...(this.receipts.get(b.id) ?? []),
        ].slice(0, 40),
      );
    // an event leaves a bot's list after a dozen newer ones: the oldest half goes when the map has grown
    if (this.pins.size > 800) for (const old of [...this.pins.keys()].slice(0, 400)) this.pins.delete(old);
    return out;
  }

  /** The bot's events as the page gets them, newest first: the desk's own (stopped, resumed, exit reports) with the receipts of its fills. */
  private withReceipts(b: Json): Json[] {
    const receipts = this.receipts.get(b.id) ?? [];
    return receipts.length ? [...receipts, ...b.state.events].sort((x, y) => y.at_ms - x.at_ms) : b.state.events;
  }

  /** A new fill: it opens or closes by what the bot holds, and the bot's position, day, fees, volume and maker share move with it. */
  private count(t: Tally, p: Json, mid: number | null): Json {
    const sz = Number(p.sz);
    t.fills += 1;
    t.first ??= Number(p.at_ms);
    if (!(sz > 0 && Number(p.px) > 0)) return p;
    // a seeded bot trades around the position it has: under it a fill buys, over it a fill sells; the price goes to that side of the mid
    const buy = t.home === null || t.pos === t.home ? Boolean(p.buy) : t.pos < t.home;
    const px = buy === Boolean(p.buy) || !mid ? Number(p.px) : Number((2 * mid - Number(p.px)).toPrecision(6));
    const worth = px * sz;
    const fee = worth * (p.maker ? FEE.maker : FEE.taker);
    const closes = t.pos !== 0 && t.pos > 0 !== buy;
    const closed = closes ? Math.min(Math.abs(t.pos), sz) : 0;
    // as the desk tells it: what the close made less this fill's fee. A bot made here has its entry price; a seeded bot's result is made up
    const pnl = !closes ? null : t.home === null && t.entry !== null ? round((px - t.entry) * closed * Math.sign(t.pos) - fee, 6) : madeDemo(Number(p.seq), Number(p.seq) % 8, px * closed);
    const next = round(t.pos + (buy ? sz : -sz), 8);
    if (next === 0) t.entry = null;
    else if (!closes) t.entry = t.entry === null || t.pos === 0 ? px : (t.entry * Math.abs(t.pos) + px * sz) / (Math.abs(t.pos) + sz);
    else if (sz > Math.abs(t.pos)) t.entry = px;
    t.pos = next;
    t.day += pnl ?? -fee;
    t.fee += fee;
    t.volume += worth;
    if (p.maker) t.maker += worth;
    const out: Json = { ...p, buy, px: String(px) };
    if (pnl === null) delete out.pnl;
    else out.pnl = pnl;
    return out;
  }

  /** The figures of a bot's row from its tally: its position on `coin`, its day and its costs. */
  private figures(b: Json, t: Tally, coin: string, mid: number | null, now: number): Json {
    const was = b.state.markets[0];
    const seeded = t.home !== null;
    // a seeded position keeps the worth its row gave it, in proportion; a bot made here is worth its size at the mid
    const usd = seeded && was && Number(was.position) !== 0 ? (Number(was.position_usd) * t.pos) / Number(was.position) : t.pos * (mid ?? 0);
    const resting = seeded && was ? Math.max(0, Number(was.worst_usd) - Math.abs(Number(was.position_usd))) : 0;
    const markets =
      t.pos === 0
        ? seeded
          ? b.state.markets.filter((m: Json) => m !== was || Number(was.position) === 0)
          : []
        : was && t.pos === Number(was.position)
          ? b.state.markets
          : [{ ...(was ?? { coin, outside: "0", held: false }), position: String(t.pos), position_usd: round(usd, 2), worst_usd: round(Math.abs(usd) + resting, 2) }, ...b.state.markets.slice(1)];
    const day = { ...b.state.day, pnl_usd: round(t.day, 2), fee_usd: round(t.fee, 2), all_pnl_usd: round(Number(b.state.day.all_pnl_usd ?? 0) + t.day - Number(b.state.day.pnl_usd ?? 0), 2) };
    const split = { maker: { volume_usd: round(t.maker, seeded ? 0 : 2) }, taker: { cost_after_30s_bps: seeded ? 4.8 : null, volume_usd: round(Math.max(0, t.volume - t.maker), seeded ? 0 : 2) } };
    if (seeded) return { markets, day, costs: b.state.costs ? { ...b.state.costs, fills: t.fills, volume_usd: round(t.volume, 0), ...split } : null };
    if (!t.fills || !(t.volume > 0)) return { markets, day, costs: null };
    // the markout is known 30 s after a fill, and the cost after 30 s with it (fee less markout), as on the desk
    const fee = round((t.fee / t.volume) * 1e4, 1);
    const measured = t.first !== null && now - t.first >= 30_000;
    return { markets, day, costs: { cost_after_30s_bps: measured ? round(fee - 0.4, 1) : null, fee_bps: fee, slippage_bps: 0, markout_30s_bps: measured ? 0.4 : null, fills: t.fills, volume_usd: round(t.volume, 2), ...split } };
  }

  private seed(): void {
    if (this.seeded) return;
    this.seeded = true;
    if (this.empty) return;
    const now = this.host.now();
    const base = (id: number, name: string, over: Json, state: Json): Json => botOf(now, id, name, over, state);
    this.bots = [
      base(
        1,
        "ema-cross",
        {
          mode: "live",
          run_in: false,
          chaos: false,
          coins: ["ETH"],
          max_order_usd: 200,
          // its run-in is behind it (34 fills), and at its loss limit the desk cancels and closes: a stopped bot with a position left the reader asking who holds it
          limits: { ...LIMITS, max_position_usd: 1500, max_day_loss_usd: 100, day_loss: "close" },
        },
        {
          markets: [],
          day: {
            pnl_usd: -103.2,
            fee_usd: 2.9,
            funding_usd: -0.4,
            lost_usd: 103.2,
            stopped: true,
            all_pnl_usd: -71,
          },
          costs: {
            cost_after_30s_bps: 6.1,
            fee_bps: 4.5,
            slippage_bps: 1.2,
            markout_30s_bps: -0.4,
            fills: 34,
            volume_usd: 6_400,
          },
          refused: { max_order: 3 },
          events: [
            {
              event: "day_loss",
              at_ms: now - 600_000,
              lost_usd: 103.2,
              limit_usd: 100,
            },
          ],
        },
      ),
      base(
        2,
        "grid-eth",
        // its orders are a few thousand dollars each, and its limits and its position are of that size
        { coins: ["ETH"], max_order_usd: 6_000, limits: { ...LIMITS, max_position_usd: 12_000, max_total_usd: 30_000, max_day_loss_usd: 400 } },
        {
          open_orders: 2,
          heard_ms: now - 46_000,
          markets: [
            {
              coin: "ETH",
              // at the simulated market's own price (markets.ts): a fill of a few coins moves the dollars by what it is worth, inside the bot's limit
              position: "-3.54",
              position_usd: -5_900,
              worst_usd: 5_900,
              outside: "0",
              held: false,
            },
          ],
          day: {
            pnl_usd: 12.4,
            fee_usd: 81.6,
            funding_usd: 0,
            lost_usd: 0,
            stopped: false,
            all_pnl_usd: 84.2,
          },
          costs: {
            cost_after_30s_bps: 3.2,
            fee_bps: 2.4,
            slippage_bps: 0.3,
            markout_30s_bps: -0.5,
            fills: 88,
            volume_usd: 340_000,
          },
          events: [
            {
              event: "exit_report",
              at_ms: now - 1_800_000,
              confirmed: true,
              orders_canceled: 2,
            },
          ],
        },
      ),
      base(
        3,
        "mm-sol",
        {
          mode: "replay",
          tape: "sol-1217.kl2",
          coins: ["SOL"],
          max_order_usd: 6_000,
          limits: { ...LIMITS, max_position_usd: 12_000, max_total_usd: 30_000, max_day_loss_usd: 400 },
        },
        {
          orders_min: 41,
          heard_ms: now - 400,
          open_orders: 4,
          markets: [
            {
              coin: "SOL",
              position: "64.0",
              position_usd: 4_600,
              worst_usd: 9_200,
              outside: "0",
              held: false,
            },
          ],
          day: {
            pnl_usd: 3.1,
            fee_usd: 81.0,
            funding_usd: 0,
            lost_usd: 0,
            stopped: false,
            all_pnl_usd: 3.1,
          },
          costs: {
            cost_after_30s_bps: 2.2,
            fee_bps: 1.5,
            slippage_bps: 0.2,
            markout_30s_bps: -0.5,
            fills: 140,
            volume_usd: 540_000,
          },
          refused: { max_order: 12 },
          tape: { coin: "SOL", start_ms: now - 28 * 60_000, end_ms: now + 42 * 60_000, playing: true, ended: null },
        },
      ),
      base(4, "arb-btc", { coins: ["BTC"] }, { heard_ms: now - 180_000 }),
      base(
        5,
        "bot-5",
        { chaos: false, ack_host_risk: false, coins: ["HYPE"] },
        { heard_ms: null },
      ),
    ];
    const lists: Record<number, Json> = {
      1: { green: true, items: items([], {}, { paper: 60, replay: 60 }) },
      2: {
        green: false,
        items: items(
          [2, 3, 6],
          {
            2: [
              {
                at_ms: now - 1_900_000,
                situation: "info429",
                what: "asked again 0.0 s after the 429 (at least 1 s), 9 requests in the 10 s after it (at most 5, as many as before it), then went on",
              },
            ],
            3: [
              {
                at_ms: now - 1_500_000,
                situation: "lost_answer",
                what: "the same order sent again after its answer was lost, without asking its status (orderStatus by cloid, or openOrders)",
              },
            ],
          },
          { paper: 60, replay: 60 },
        ),
      },
      3: {
        green: false,
        items: items(
          [1, 4, 6],
          {
            4: [
              {
                at_ms: now - 60_000,
                situation: "refusal",
                what: "limit max_order: this order is worth $120, above the $50 limit of this bot",
              },
            ],
          },
          { paper: 60, replay: 24 },
        ),
      },
      4: { green: true, items: items([6], {}, { paper: 60, replay: 60 }) },
      5: {
        green: false,
        items: items([1, 2, 3, 5, 6], {}, { paper: 0, replay: 0 }),
      },
    };
    for (const b of this.bots) b.checklist = lists[b.id];
    this.journal.set(1, [
      {
        at_ms: now - 700_000,
        kind: "refusal",
        rule: "max_order",
        text: "limit max_order: this order is worth $240, above the $200 limit of this bot",
      },
    ]);
    this.journal.set(3, [
      {
        at_ms: now - 60_000,
        kind: "refusal",
        rule: "max_order",
        text: "limit max_order: this order is worth $120, above the $50 limit of this bot",
      },
    ]);
    this.journal.set(2, [
      {
        at_ms: now - 3_600_000,
        kind: "info",
        rule: "ignored",
        text: "approveBuilderFee ignored: KERF keeps the key · not counted as a refusal",
      },
    ]);
    this.journal.set(4, [
      {
        at_ms: now - 60_000,
        kind: "event",
        rule: "world",
        text: "moved REPLAY → PAPER",
      },
    ]);
  }

  request(method: string, path: string, body: Json): unknown {
    this.seed();
    const now = this.host.now();
    if (path === "/api/bots/state") {
      const rows = this.bots.map((b) => {
        const shift = now - b.state.now_ms;
        const heard =
          b.state.heard_ms === null
            ? null
            : b.id === 3
              ? now - 400
              : b.state.heard_ms + shift;
        const born = this.born.get(b.id);
        const coin = b.coins[0] ?? born?.coin ?? "ETH";
        const mid = this.host.mid(coin);
        if (born) {
          // a bot made in the sandbox: silent at first, then its first question, then its first order
          const kind = born.sample ? "sample" : "bot";
          const since = now - born.at;
          const ends = born.sample ? Number(b.sample?.ends_ms ?? born.at + SAMPLE_MS) : Infinity;
          const ended = now > ends;
          const first = born.at + ORDER_AFTER[kind];
          const price = (side: number) => String(Number(((mid ?? 2000) * (1 + side * 0.0004)).toPrecision(6)));
          const t = this.tally(b);
          const flow: Json[] = [];
          // each event is told as it was first told (its price is the price of its moment), and a fill is counted once
          const tell = (p: Json) => flow.push(this.told(b, p, mid));
          // the price an order of this bot was placed at, where the page was told of it
          const placed = (seq: number, side: number): string => String(this.pins.get(`${b.id}:${seq}`)?.px ?? price(side));
          const one = 9_000_000 + b.id * 100;
          const round0 = 9_000_000 + b.id * 100_000 + (born.run ?? 0) * 1_000;
          const rounds = Math.floor((Math.min(now, ends) - first) / 3_000);
          if (now >= first) {
            if (!born.sample) tell({ seq: one, at_ms: first, kind: "order", coin, buy: true, px: price(-1), sz: "0.02" });
            else {
              for (let k = Math.max(0, rounds - 5); k <= rounds; k++) {
                const at = first + k * 3_000;
                const seq = round0 + k * 4;
                // every fourth round one of the quotes of the round before is taken, at the price it rested at: the bid while the bot is
                // flat, the offer while it is long; in the other rounds the quotes are taken off and placed again
                const buy = k % 4 === 3 ? t.pos <= 0 : k % 2 === 0;
                if (k > 0) tell({ seq, at_ms: at - 200, kind: k % 4 === 3 ? "fill" : "cancel", coin, buy, px: placed(seq - 4 + (buy ? 1 : 2), buy ? -1 : 1), sz: "0.02", ...(k % 4 === 3 ? { maker: true } : {}) });
                tell({ seq: seq + 1, at_ms: at, kind: "order", coin, buy: true, px: price(-1), sz: "0.02" });
                tell({ seq: seq + 2, at_ms: at + 40, kind: "order", coin, buy: false, px: price(1), sz: "0.02" });
              }
              // its end is a person's Stop and close, as on the desk: what it still holds is closed at the market
              if (ended && t.pos !== 0) tell({ seq: round0 + 999, at_ms: ends, kind: "fill", coin, buy: t.pos < 0, px: String(Number((mid ?? 2000).toPrecision(6))), sz: String(Math.abs(t.pos)), maker: false });
              else if (ended && this.pins.has(`${b.id}:${round0 + 999}`)) flow.push(this.pins.get(`${b.id}:${round0 + 999}`)!);
            }
          }
          const resting = now >= first && !ended;
          const orders = !resting
            ? []
            : (born.sample ? [-1, 1] : [-1]).map((side) => ({ oid: 650_000_000_000 + b.id * 10 + side + 1, coin, buy: side < 0, px: placed(born.sample ? round0 + rounds * 4 + (side < 0 ? 1 : 2) : one, side), sz: "0.02", t_ms: born.sample ? Math.max(first, now - ((now - first) % 3_000)) : first }));
          const heard = since >= HEARD_AFTER[kind] ? (ended ? ends : now - 300) : null;
          const figures = this.figures(b, t, coin, mid, now);
          return {
            ...b,
            gate: { client: born.sample ? "kerf-sample" : null, orders_min: born.sample && resting ? 40 : 0, weight_min: heard === null ? 0 : 20, p50_ms: heard === null ? null : 2, p95_ms: heard === null ? null : 6, last_ms: heard, reconnects: 0 },
            journal: [...(this.journal.get(b.id) ?? [])].reverse(),
            state: { ...b.state, ...figures, held: heldOf({ ...b.state, ...figures }), now_ms: now, heard_ms: heard, open_orders: orders.length, orders, flow, events: this.withReceipts(b), spark: sparkOf(figures.day.pnl_usd, b.id, now) },
          };
        }
        // a bot a person stopped sends nothing until it is resumed: its orders are off, and its list has no event of that time
        const halted = (at: number): boolean => b.state.events.find((e: Json) => (e.event === "stopped" || e.event === "resumed") && e.at_ms < at)?.event === "stopped";
        const made = flowOf(b.id, coin, now, mid).filter((p) => !halted(p.at_ms));
        // what the list had when the desk began is in the row's figures already; each event after it is told once and a fill is counted once
        const since = (this.since ??= now);
        const t = this.tally(b, made.filter((p) => p.at_ms <= since));
        const flow = made.map((p) => this.told(b, p, mid));
        const figures = this.figures(b, t, coin, mid, now);
        return {
          ...b,
          gate: gateOf(b.id, heard),
          journal: [...(this.journal.get(b.id) ?? [])].reverse(),
          state: {
            ...b.state,
            ...figures,
            held: heldOf({ ...b.state, ...figures }),
            now_ms: now,
            heard_ms: heard,
            orders: halted(now + 1) ? [] : ordersOf(b.id, coin, mid, now),
            flow,
            events: this.withReceipts(b),
            spark: sparkOf(figures.day.pnl_usd ?? 0, b.id, now),
          },
        };
      });
      const gate = {
        overhead_p50_us: 820,
        overhead_p95_us: 3_100,
        upstream_p50_ms: 274,
        upstream_p95_ms: 410,
        waits_p95_ms: 160,
        waits: 3,
        requests: 240,
      };
      return {
        bots: rows,
        now_ms: now,
        door: { unknown_tokens_1m: 0, gate },
        demo: true,
      };
    }
    if (path === "/api/bots" || path === "/api/bots/sample") {
      const sample = path === "/api/bots/sample";
      const running = sample ? this.bots.find((b) => b.sample) : undefined;
      if (running) {
        // "Start the sample" again takes the same bot: while it runs its end stays where it was, after its end ten new minutes start (as the desk does)
        const ends = Number(running.sample?.ends_ms ?? 0) > now ? Number(running.sample?.ends_ms) : now + SAMPLE_MS;
        // a new run: its events are numbered after the last run's (they began at the same number, and the page took them for old ones)
        if (ends === now + SAMPLE_MS) this.born.set(running.id, { at: now, sample: true, run: (this.born.get(running.id)?.run ?? 0) + 1 });
        running.sample = { coin: "ETH", ends_ms: ends };
        return { bot: { id: running.id, name: running.name, mode: "paper", coins: running.coins, max_order_usd: running.max_order_usd }, coin: "ETH", ends_ms: ends };
      }
      // as the desk does: the sample opens nothing beside a position of the account on its market, and says so before it is made
      const beside = sample ? (this.host.position?.("ETH") ?? 0) : 0;
      if (beside !== 0)
        this.host.refuse(
          `the PAPER account is ${beside > 0 ? "long" : "short"} ${String(Math.abs(beside))} ETH, and that is not the sample bot's: a bot opens nothing beside it. Close that position, then start the sample`,
          409,
        );
      const id = this.bots.reduce((most, b) => Math.max(most, b.id), 0) + 1;
      const name = sample ? SAMPLE_NAME : typeof body.name === "string" && body.name.trim() ? body.name.trim() : "bot";
      if (this.bots.some((b) => b.name === name)) this.host.refuse(`a bot named ${name} is there already`, 409);
      const coins = sample ? ["ETH"] : exactCoins(Array.isArray(body.coins) ? body.coins : [], (m) => this.host.refuse(m));
      // the sample bot has the limits the desk gives it ($100 an order, $300 of position, $50 of loss a day); a person's bot has none until they set them
      const limits = sample
        ? { ...LIMITS, max_position_usd: 300, max_total_usd: 300, max_day_loss_usd: 50, max_orders_min: 120, silence_s: 0, silence: "cancel" }
        : { ...LIMITS, max_position_usd: 0, max_total_usd: 0, max_day_loss_usd: 0, max_orders_min: 0, silence_s: 0, silence: "stay", ...(body.limits ?? {}) };
      const made = botOf(
        now,
        id,
        name,
        { coins, chaos: false, ack_host_risk: false, max_order_usd: sample ? 100 : Number(body.max_order_usd) || 0, max_leverage: 0, limits, created_ms: now, ...(sample ? { sample: { coin: "ETH", ends_ms: now + SAMPLE_MS } } : {}) },
        { heard_ms: null, limits },
      );
      // every bot has its checklist from the desk, a new one with nothing done yet (newcomer 23.12: the card said "0 of 6" over no items)
      made.checklist = { green: false, items: items([1, 2, 3, 5, 6], {}, { paper: 0, replay: 0 }) };
      this.bots.push(made);
      // a bot of all markets trades where the account holds nothing: beside a person its orders would be refused, and the sandbox shows one state
      const free = FIRST_MARKETS.find((c) => this.host.mid(c) != null && !(this.host.position?.(c) ?? 0));
      this.born.set(id, { at: now, sample, ...(sample || coins.length > 0 || !free ? {} : { coin: free }) });
      const bot = { id, name, mode: "paper", coins, max_order_usd: made.max_order_usd };
      return sample
        ? { bot, coin: "ETH", ends_ms: now + SAMPLE_MS }
        : { bot, token: "sandbox-token-0123456789abcdef", base_url: "http://127.0.0.1:8787/hl/sandbox-token-0123456789abcdef" };
    }
    const id = Number(path.split("/")[3]);
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) this.host.refuse("no bot with that number", 404);
    const what = path.split("/").slice(4).join("/");
    if (what === "checklist/reset") {
      if (bot!.mode === "live")
        this.host.refuse(
          "a LIVE bot's checklist is what let it there: move it to PAPER first to start it over",
          409,
        );
      bot!.checklist = {
        green: false,
        items: items([1, 2, 3, 6], {}, { paper: 0, replay: 0 }),
      };
      this.journal.set(id, [
        ...(this.journal.get(id) ?? []),
        {
          at_ms: now,
          kind: "event",
          rule: "checklist",
          text: "checklist started over from 0",
        },
      ]);
      return { bot, checklist: bot!.checklist };
    }
    if (what === "token") {
      this.journal.set(id, [
        ...(this.journal.get(id) ?? []),
        {
          at_ms: now,
          kind: "event",
          rule: "token",
          text: "a new token: the old one opens nothing",
        },
      ]);
      return {
        bot,
        token: "sandbox-token-fedcba9876543210",
        base_url: "http://127.0.0.1:8787/hl/sandbox-token-fedcba9876543210",
      };
    }
    if (method === "DELETE") {
      this.bots = this.bots.filter((b) => b.id !== id);
      return { ok: true, orders_canceled: true, note: null };
    }
    if (what === "stop") {
      // the sample's ten minutes end now: its orders go and it asks nothing more
      if (bot!.sample) bot!.sample = { ...bot!.sample, ends_ms: now };
      const canceled = bot!.state.open_orders;
      bot!.state.open_orders = 0;
      if (body.flatten) {
        bot!.state.markets = [];
        // a seeded bot's position is closed here; the sample's own end closes its position with a fill (the state above)
        const t = this.tallies.get(bot!.id);
        if (t && t.home !== null) [t.pos, t.home] = [0, 0];
      }
      const closed = body.flatten ? [] : [];
      const report = {
        event: "exit_report",
        kind: "exit",
        confirmed: true,
        checked: true,
        flatten: Boolean(body.flatten),
        orders_canceled: canceled,
        closed,
        left: { orders: 0, positions: [] },
        ms: 1_800,
      };
      bot!.state.events = [
        { event: "stopped", by: "a person", at_ms: now },
        { ...report, at_ms: now },
        ...bot!.state.events,
      ];
      return { status: "ok", response: { type: "kerfExit", data: report } };
    }
    if (what === "resume") {
      bot!.state.day.stopped = false;
      // the desk counts the loss anew from here; the result of the day stays
      bot!.state.day.lost_usd = 0;
      bot!.state.events = [
        { event: "resumed", at_ms: now, still_outside: [] },
        ...bot!.state.events,
      ];
      return { ok: true, still_outside: [] };
    }
    if (what === "name") {
      // the rule of a new bot's name, as the desk has it (crates/kerf/src/bot_name.rs)
      const name = [...String(body.name ?? "").trim()].slice(0, 40).join("");
      // eslint-disable-next-line no-control-regex
      if (!name || /[\u0000-\u001f\u007f]/.test(name)) this.host.refuse("a bot needs a name: letters, digits and signs on one line");
      if (bot!.sample) this.host.refuse("the sample bot keeps its name: connect a bot of your own to name it", 409);
      bot!.name = name;
      return { bot: { id: bot!.id, name } };
    }
    if (what === "options") {
      if (bot!.sample && body.chaos === true) this.host.refuse("the sample bot stays in Paper, without Chaos", 409);
      // the names first, as the desk does: a name that is no market is refused before anything else
      if (Array.isArray(body.coins) && bot!.mode !== "replay")
        body.coins = exactCoins(body.coins, (m) => this.host.refuse(m));
      const held = heldOf(bot!.state);
      if (
        (typeof body.chaos === "boolean" && body.chaos !== bot!.chaos) ||
        Array.isArray(body.coins)
      ) {
        if (held.left)
          this.host.refuse(
            `${bot!.name} still holds ${held.left} where it trades now: ${held.way_out}. ${Array.isArray(body.coins) ? "Its markets change" : "Chaos changes"} with nothing left behind`,
            409,
          );
      }
      if (Array.isArray(body.coins)) {
        if (bot!.mode === "replay")
          this.host.refuse(
            "a REPLAY bot trades its tape's market: move it to PAPER to name others",
          );
        bot!.coins = body.coins;
      }
      for (const key of ["chaos", "ack_host_risk"])
        if (typeof body[key] === "boolean") bot![key] = body[key];
      for (const key of ["max_order_usd", "max_leverage"])
        if (typeof body[key] === "number") bot![key] = body[key];
      if (body.limits) {
        const none = body.limits.no_limits === true;
        const zero = { max_position_usd: 0, max_total_usd: 0, max_day_loss_usd: 0, max_price_bps: 0, max_orders_min: 0, hours: [], silence_s: 0, silence: "stay" };
        bot!.limits = { ...bot!.limits, no_limits: false, ...(none ? zero : {}), ...body.limits, unchecked: false };
      }
      // item 5 of the checklist: a person has decided about the limits, and has read the host risk
      const l = bot!.limits;
      const decided = l.no_limits || bot!.max_order_usd > 0 || bot!.max_leverage > 0 || l.max_position_usd > 0 || l.max_day_loss_usd > 0 || l.silence_s > 0;
      for (const item of bot!.checklist?.items ?? []) if (item.n === 5) item.ok = Boolean(decided && bot!.ack_host_risk);
      return { bot };
    }
    if (what === "world") {
      if (bot!.sample && body.world && body.world !== "paper") this.host.refuse("the sample bot stays in Paper", 409);
      if (body.latency) bot!.latency = body.latency;
      if (!body.world) return { bot };
      const held = heldOf(bot!.state);
      if (held.left) {
        this.host.refuse(
          `${bot!.name} still holds ${held.left} where it trades now: ${held.way_out}. A bot moves to another world with nothing left behind`,
          409,
        );
      }
      // as the core: the checklist is advice, what is open goes into the journal; the run-in is on unless turned off
      const toLive = body.world === "live" && bot!.mode !== "live";
      const open = toLive
        ? (bot!.checklist?.items ?? [])
            .filter((i: Json) => i.n <= 5 && !i.ok)
            .map((i: Json) => `${i.n}. ${i.what}`)
        : [];
      const runIn = body.run_in !== false;
      const from = String(bot!.mode).toUpperCase();
      bot!.mode = body.world;
      bot!.tape = body.world === "replay" ? body.tape : null;
      // the recording starts within five minutes, or at the minute of the hour it was recorded at
      const starts = now + (body.start === "hour" ? 41 : 4) * 60_000;
      if (body.world === "replay") bot!.state.tape = { coin: bot!.coins[0] ?? "SOL", start_ms: starts, end_ms: starts + 70 * 60_000, playing: false, ended: null };
      else delete bot!.state.tape;
      if (toLive) {
        bot!.run_in = runIn;
        bot!.chaos = false;
      }
      const said = (text: string) => ({
        at_ms: now,
        kind: "event",
        rule: "world",
        text,
      });
      this.journal.set(id, [
        ...(this.journal.get(id) ?? []),
        said(`moved ${from} → ${String(body.world).toUpperCase()}`),
        ...(open.length
          ? [
              said(
                `moved to LIVE · checklist ${6 - open.length} of 6 (advice)`,
              ),
            ]
          : []),
        ...(toLive && !runIn
          ? [
              said(
                "run-in turned off: its first LIVE orders are not held to small sizes",
              ),
            ]
          : []),
      ]);
      return { bot };
    }
    return { bot };
  }
}
