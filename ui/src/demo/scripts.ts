// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// KERF Script on the sandbox's simulated core: the desk's script routes (crates/kerf/src/api_script.rs)
// answered over the simulator's own market. The language is the desk's own engine (./scriptEngine.ts);
// what this file adds is what the desk's core adds: the bars a script runs over (the simulated
// history of a market, the flow and the context from the simulated recording, the funding rates),
// the saved scripts (kept in memory, for the visit), backtests with the core's settings and
// refusals, and strategies that are evaluated on every simulated bar close and trade through the
// simulator's paper engine. No DOM, erasable TypeScript only.

import { MAX_SOURCE_BYTES, scriptNameProblem, stripSchemaLine } from "../scriptFile.ts";
import type { BacktestConfigIn, SavedScript, ScriptMarket, ScriptOutput, StrategyAction, StrategyEntry, StrategyExit, StrategyLimits, StrategyMode, StrategyStatus, StrategyView } from "../scriptTypes.ts";
import type { ScriptAsk, ScriptStatus } from "./proposals.ts";
import type { BarInterval, Candle, Dataset } from "../types";
import type { Bars } from "./importer.ts";
import { barUsd } from "./markets.ts";
import { hash01, mulberry32 } from "./rng.ts";
import { scriptEngine, scriptEngineFailure } from "./scriptEngine.ts";

const INTERVAL_MS: Record<BarInterval, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
const HOUR_MS = 3_600_000;
/** The widths the core serves, in the words of its refusal to any other. */
export const INTERVAL_WORDS = '"1m", "5m", "15m", "30m", "1h", "4h", "1d"';
export const DEFAULT_BARS = 500;
export const MIN_BARS = 50;
export const MAX_BARS = 5000;
const MAX_SCRIPTS = 200;
/** the history each strategy evaluation runs over */
const EVAL_BARS = 500;
const MAX_STRATEGIES = 4;
const MAX_NOTIONAL_USD = 1_000_000;
const MAX_TRADES_PER_HOUR = 60;
const ACTIONS_KEPT = 50;
/** a bar is evaluated this long after it closed */
const AFTER_CLOSE_MS = 2_000;
/** bars older than the candles the chart holds, made once for a market and interval */
const PAST_BARS = 4_700;
/** the context (open interest, mark, oracle) is recorded this often, in simulated time */
export const CONTEXT_EVERY_MS = 5_000;
const CONTEXT_KEEP = 4_000;
/** a settled funding rate older than this is not taken for a bar */
const FUNDING_MAX_AGE_MS = 2 * HOUR_MS;
const MIN_ORDER_USD = 10;
const DEFAULT_ORDER_USD = 100;
const NOT_READY = "the script engine is still loading";

type Json = Record<string, unknown>;

/** What the routes need of a market of the simulated core. */
export interface ScriptMarketInfo {
  coin: string;
  name: string;
  spot: boolean;
  idx: number;
  /** the market whose walk this one's history follows: a spot pair moves with its perp (itself for every other market) */
  shape?: number;
  /** what its trades add up to in a millisecond, USD: the volume of its candles */
  tradedPerMs: number;
  /** the volatility of its group's walk, per second */
  sigma: number;
  takerBps: number;
  makerBps: number;
  builderBps: number;
  /** hourly funding rate */
  funding: number;
  oiUsd: number;
  mid: number;
  oracle: number;
}

export interface FlowRead {
  bars: { t_ms: number; buy: number; sell: number }[];
  intervals: [number, number][];
  dropped: number;
}

/** What the routes need of the simulated desk around them. */
export interface ScriptHost {
  now(): number;
  /** when the sandbox's clock first ticked: the funding the simulated desk pays begins there */
  started(): number;
  refuse(message: string): never;
  coins(): readonly string[];
  /** refuses a market the desk does not list */
  market(coin: string): ScriptMarketInfo;
  /** the candles the chart holds: the newest few hundred, the last one forming */
  candles(coin: string, interval: BarInterval): readonly Candle[];
  snap(coin: string, px: number): number;
  /** the simulated recording's trades of a market, by bar */
  flow(coin: string, from: number, to: number, span: number): FlowRead;
  position(coin: string): { szi: number; upnl: number };
  /** what the market made since `sinceMs`: realized after fees, plus the open position's P&L */
  pnlSince(coin: string, sinceMs: number): number;
  /** why no new order may go out on the market: an engine is still working one; null when none is */
  busy(coin: string): string | null;
  /** places an entry through the simulated engines; says what was placed, or throws the refusal */
  enter(coin: string, isBuy: boolean, usd: number, mode: StrategyEntry, stop: { stop_pct?: number; tp_pct?: number }): string;
  /** closes the position of the market through the simulated engines */
  leave(coin: string, mode: StrategyExit): string;
  flatten(coin: string): string;
  /** Propose mode: the desk's proposal queue (./proposals.ts). A strategy that proposes places nothing, so it never calls `enter`, `leave` or `flatten`. */
  propose?(ask: ScriptAsk): { id: string; status: string; task_id: number | null };
  /** what became of a proposal of the strategy's own (null: the desk has none such) */
  proposalOf?(name: string, id: string): ScriptStatus | null;
  /** the strategy takes back a proposal of its own that still waits */
  withdraw?(name: string, id: string, why: string): void;
  /** an imported file (`POST /api/import`) by its id; refuses one that is not there */
  dataset(id: string): { dataset: Dataset; bars: Bars };
}

// ---- bars ----

/**
 * `count` bars older than `anchor`, oldest first: a walk that reverts to the anchor's price, with the
 * wicks and volumes of the candles the chart holds. The same seed gives the same bars.
 */
export function olderBars(anchor: Candle, count: number, span: number, sigma: number, perMs: number, seed: number, snap: (px: number) => number): Candle[] {
  const rnd = mulberry32(seed);
  const step = (sigma * Math.sqrt(span / 1000)) / 1.6;
  const px = anchor.o;
  const out: Candle[] = [];
  let level = 0;
  for (let i = 1; i <= count; i += 1) {
    const close = px * Math.exp(level);
    level = level * 0.992 + (rnd() + rnd() + rnd() - 1.5) * 2 * step;
    const open = px * Math.exp(level);
    const wick = step * px * (0.3 + rnd());
    const hi = Math.max(open, close) + wick * rnd();
    const lo = Math.min(open, close) - wick * rnd();
    const traded = barUsd(perMs, span, rnd()) / px;
    out.push({ t: anchor.t - i * span, o: snap(open), h: snap(hi), l: snap(lo), c: snap(close), v: Number(traded.toFixed(2)), n: Math.round(40 + rnd() * 500) });
  }
  return out.reverse();
}

/** The hourly funding rates of a market from `from` to `to`: the rate the simulated desk pays for the hour it started in and after, a steady wobble around it before. */
export function fundingRows(m: Pick<ScriptMarketInfo, "idx" | "funding" | "spot">, from: number, to: number, started: number): { time: number; rate: number }[] {
  if (m.spot) return [];
  const rows: { time: number; rate: number }[] = [];
  for (let hour = Math.floor(from / HOUR_MS); hour <= Math.floor(to / HOUR_MS); hour += 1) {
    const time = hour * HOUR_MS;
    const wobble = 1 + 0.7 * Math.sin(hour / 9 + m.idx) + 0.5 * (hash01(m.idx, hour, 17) - 0.5);
    rows.push({ time, rate: time + HOUR_MS > started ? m.funding : Number((m.funding * wobble).toPrecision(6)) });
  }
  return rows;
}

function fundingFor(rows: readonly { time: number; rate: number }[], end: number): number | null {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].time <= end) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return null;
  const row = rows[lo - 1];
  return end - row.time <= FUNDING_MAX_AGE_MS ? row.rate : null;
}

const covered = (intervals: readonly (readonly [number, number])[], open: number, end: number) => intervals.some(([a, b]) => a <= open && b >= end);
const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);

interface ContextSample {
  t: number;
  oi: number;
  mark: number;
  oracle: number;
}

interface Built {
  bars: Record<string, (number | null)[]>;
  funding: { time: number; rate: number }[];
  market: ScriptMarket;
  closed: number;
  takerBps: number;
  builderBps: number;
}

/** What the desk's core refuses a backtest's settings with: a number outside its range. */
function inRange(value: unknown, lo: number, hi: number, what: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const number = typeof value === "number" ? value : NaN;
  if (!(Number.isFinite(number) && number >= lo && number <= hi)) throw new Error(`${what} is ${lo} to ${hi}, not ${String(value)}`);
  return number;
}

/** The backtest's settings from the page's, with the market's fees unless custom ones are given. */
export function backtestConfig(s: BacktestConfigIn, takerBps: number, builderBps: number): Record<string, unknown> {
  if (s.fee_mode !== undefined && s.fee_mode !== "account" && s.fee_mode !== "custom") throw new Error(`fee_mode is "account" or "custom", not ${JSON.stringify(s.fee_mode)}`);
  const custom = s.fee_mode === "custom";
  return {
    order_usd: inRange(s.order_usd, 10, 10_000_000, "the order size ($)") ?? null,
    initial_equity: inRange(s.initial_equity, 10, 1e9, "the starting equity ($)") ?? 1000,
    taker_bps: custom ? (inRange(s.taker_bps, 0, 100, "the taker fee (bps)") ?? takerBps) : takerBps,
    builder_bps: custom ? (inRange(s.builder_bps, 0, 100, "the builder fee (bps)") ?? builderBps) : builderBps,
    slippage_bps: inRange(s.slippage_bps, 0, 500, "the slippage (bps)") ?? 2,
    use_funding: s.use_funding ?? true,
    stop_loss_pct: inRange(s.stop_loss_pct, 0.01, 100, "the stop (%)") ?? null,
    take_profit_pct: inRange(s.take_profit_pct, 0.01, 1000, "the target (%)") ?? null,
  };
}

/** A proposal of a strategy that proposes and has not seen the end of. */
interface Ask {
  id: string;
  barMs: number;
  action: string;
  /** the desk's task, once a person confirmed it */
  task: number | null;
}

interface Strategy {
  view: StrategyView;
  source: string;
  inputs: Record<string, number>;
  settings: { stop_loss_pct?: number; take_profit_pct?: number; order_usd?: number };
  /** times of the entries and exits it made, for its trades an hour */
  trades: number[];
  /** Propose mode: the entry it asked for, and the exit it asked for (each is waiting for a person, or its task still works) */
  entryAsk: Ask | null;
  exitAsk: Ask | null;
  /** the last evaluation's bar and close, as a proposal says them */
  evidence: string;
}

const lower = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export class SimScripts {
  private host: ScriptHost;
  private saved: SavedScript[] = [];
  private strategies: Strategy[] = [];
  /** bars older than the chart's candles, with the first candle seen last, per market and interval */
  private past = new Map<string, { bars: Candle[]; first: Candle }>();
  private context = new Map<string, ContextSample[]>();
  private contextAt = -Infinity;
  private contextFrom: number | null = null;
  private tickNo = 0;

  constructor(host: ScriptHost) {
    this.host = host;
  }

  /** Whether the route is one of the script routes. */
  handles(method: string, path: string): boolean {
    if (method === "GET") return path === "/api/script/library" || path === "/api/scripts" || path === "/api/script/strategies";
    return ["/api/script/run", "/api/script/backtest", "/api/script/bars", "/api/scripts/save", "/api/scripts/remove", "/api/script/strategy/start", "/api/script/strategy/stop"].includes(path);
  }

  request(method: string, path: string, body: Json): unknown {
    if (method === "GET") {
      if (path === "/api/script/library") return this.library();
      if (path === "/api/scripts") return { scripts: this.list() };
      return { strategies: this.views() };
    }
    switch (path) {
      case "/api/script/run":
        return this.run(body);
      case "/api/script/backtest":
        return this.backtest(body);
      case "/api/script/bars":
        return this.barsRoute(body);
      case "/api/scripts/save":
        return this.save(body);
      case "/api/scripts/remove":
        return this.remove(body);
      case "/api/script/strategy/start":
        return this.start(body);
      default:
        return this.stop(body);
    }
  }

  // ---- the engine ----

  private engine() {
    const engine = scriptEngine();
    if (engine) return engine;
    const failed = scriptEngineFailure();
    return this.host.refuse(failed ? `the script engine could not start: ${failed}` : NOT_READY);
  }

  private text(body: Json, name: string): string {
    const value = body[name];
    if (typeof value !== "string") this.host.refuse(`missing field \`${name}\``);
    return value as string;
  }

  private interval(body: Json): BarInterval {
    const value = body.interval;
    if (typeof value !== "string") this.host.refuse("missing field `interval`");
    if (!Object.prototype.hasOwnProperty.call(INTERVAL_MS, value as string)) this.host.refuse(`unknown variant ${JSON.stringify(value)}, expected one of ${INTERVAL_WORDS}`);
    return value as BarInterval;
  }

  private count(body: Json): number {
    const value = body.bars === undefined || body.bars === null ? DEFAULT_BARS : Number(body.bars);
    return Math.min(MAX_BARS, Math.max(MIN_BARS, Number.isFinite(value) ? Math.floor(value) : DEFAULT_BARS));
  }

  private inputs(body: Json): Record<string, number> {
    const out: Record<string, number> = {};
    if (body.inputs && typeof body.inputs === "object") for (const [name, value] of Object.entries(body.inputs as Json)) if (typeof value === "number" && Number.isFinite(value)) out[name] = value;
    return out;
  }

  /** `GET /api/script/library` */
  library(): unknown {
    const answer = this.engine().call({ op: "library" }) as Json;
    return { ...answer, limits: { source_bytes: MAX_SOURCE_BYTES, statements: 512, ops_per_bar: 400, ops_fixed: 10_000, plots: 32, bars: MAX_BARS } };
  }

  // ---- history, flow, context ----

  /** One tick of the sandbox: the context is recorded, a bar that has just closed is handed to the strategies. */
  step() {
    this.tickNo += 1;
    const now = this.host.now();
    if (now - this.contextAt >= CONTEXT_EVERY_MS) {
      this.contextAt = now;
      this.contextFrom ??= now;
      for (const coin of this.host.coins()) {
        const m = this.host.market(coin);
        if (m.spot) continue;
        const list = this.context.get(coin) ?? [];
        list.push({ t: now, oi: m.oiUsd / m.mid, mark: m.mid, oracle: m.oracle });
        if (list.length > CONTEXT_KEEP) list.shift();
        this.context.set(coin, list);
      }
    }
    // the candle the chart drops from its list is kept here
    for (const [key, held] of this.past) {
      const [coin, interval] = key.split("|") as [string, BarInterval];
      const cached = this.host.candles(coin, interval);
      if (cached.length > 0 && cached[0].t !== held.first.t) {
        if (held.first.t > held.bars[held.bars.length - 1]?.t) held.bars.push(held.first);
        held.first = { ...cached[0] };
      }
    }
    for (const s of this.strategies) if (s.view.status === "running") this.evaluate(s);
  }

  /** The bars of a market's history, oldest first, the newest candle forming. */
  private history(coin: string, interval: BarInterval): Candle[] {
    const key = `${coin}|${interval}`;
    const cached = this.host.candles(coin, interval);
    let held = this.past.get(key);
    if (!held) {
      const m = this.host.market(coin);
      const span = INTERVAL_MS[interval];
      const seed = Math.imul((m.shape ?? m.idx) + 1, 7919) ^ span ^ 0x2545f491;
      held = { bars: olderBars(cached[0], PAST_BARS, span, m.sigma, m.tradedPerMs, seed, (px) => this.host.snap(coin, px)), first: { ...cached[0] } };
      this.past.set(key, held);
    }
    return [...held.bars, ...cached];
  }

  private build(coin: string, interval: BarInterval, count: number): Built {
    const m = this.host.market(coin);
    const span = INTERVAL_MS[interval];
    const now = this.host.now();
    const candles = this.history(coin, interval).slice(-count);
    const n = candles.length;
    const bars: Record<string, (number | null)[]> = {
      time: candles.map((c) => c.t),
      open: candles.map((c) => c.o),
      high: candles.map((c) => c.h),
      low: candles.map((c) => c.l),
      close: candles.map((c) => c.c),
      volume: candles.map((c) => c.v),
    };
    const rows = fundingRows(m, candles[0].t - 2 * HOUR_MS, now, this.host.started());
    if (!m.spot) bars.funding = candles.map((c) => fundingFor(rows, c.t + span));
    const closed = candles.filter((c) => c.t + span <= now).length;

    // the flow and the context, from the simulated recording only
    const from = candles[0].t;
    const to = candles[n - 1].t + span;
    const read = this.host.flow(coin, from, to, span);
    const byTime = new Map(read.bars.map((bar) => [bar.t_ms, bar]));
    const buy: (number | null)[] = new Array(n).fill(null);
    const sell: (number | null)[] = new Array(n).fill(null);
    const oi: (number | null)[] = new Array(n).fill(null);
    const mark: (number | null)[] = new Array(n).fill(null);
    const oracle: (number | null)[] = new Array(n).fill(null);
    let flowBars = 0;
    let contextBars = 0;
    const samples = this.context.get(coin) ?? [];
    let at = 0;
    candles.forEach((c, i) => {
      if (covered(read.intervals, c.t, Math.min(c.t + span, now))) {
        const bar = byTime.get(c.t);
        buy[i] = bar?.buy ?? 0;
        sell[i] = bar?.sell ?? 0;
        flowBars += 1;
      }
      while (at < samples.length && samples[at].t < c.t) at += 1;
      let last: ContextSample | null = null;
      for (let j = at; j < samples.length && samples[j].t < c.t + span; j += 1) last = samples[j];
      if (last) {
        oi[i] = finite(last.oi);
        mark[i] = finite(last.mark);
        oracle[i] = finite(last.oracle);
        contextBars += 1;
      }
    });
    if (flowBars > 0) {
      bars.buy_vol = buy;
      bars.sell_vol = sell;
    }
    if (contextBars > 0) {
      bars.oi = oi;
      bars.mark = mark;
      bars.oracle = oracle;
    }
    const inside = read.intervals.filter(([a, b]) => b > from && a < to).map(([a, b]): [number, number] => [Math.max(a, from), Math.min(b, to)]);
    return {
      bars,
      funding: rows,
      closed,
      takerBps: m.takerBps,
      // a backtest and a replay fill as takers or as the person's own limits: no builder code (core_script.rs)
      builderBps: 0,
      market: {
        coin: m.coin,
        name: m.name,
        interval: interval as ScriptMarket["interval"],
        spot: m.spot,
        complete: true,
        taker_bps: m.takerBps,
        maker_bps: m.makerBps,
        builder_bps: 0,
        fees_source: "base",
        recorded: { intervals: inside, flow_bars: flowBars, context_bars: contextBars, dropped: read.dropped },
        funding_rows: rows.length,
      },
    };
  }

  /**
   * The bars of a market, or of a spread when the request has one: the bars both markets have, the
   * spread of their opens and closes (its high and low are the higher and lower of the two), no
   * volume or flow, the funding of A less beta times the funding of B, and the fees of both legs.
   */
  private buildFor(body: Json, coin: string, interval: BarInterval, count: number): Built {
    // an imported file stands in for the market: its bars, the default fee rates, no recording and no spread
    if (body.dataset !== undefined && body.dataset !== null) return this.buildImported(String(body.dataset), count);
    const raw = body.spread;
    if (raw === undefined || raw === null) return this.build(coin, interval, count);
    if (typeof raw !== "object") return this.host.refuse("invalid type: expected a spread of {leg_b, mode, beta}");
    const spread = raw as Json;
    const legB = spread.leg_b;
    if (typeof legB !== "string") return this.host.refuse("missing field `leg_b`");
    const mode = spread.mode;
    if (mode !== "ratio" && mode !== "diff" && mode !== "basis_bps") return this.host.refuse(`unknown variant ${JSON.stringify(mode)}, expected one of "ratio", "diff", "basis_bps"`);
    if (legB === coin) return this.host.refuse("a spread needs two different markets");
    const beta = spread.beta === undefined || spread.beta === null ? 1 : Number(spread.beta);
    if (!(Number.isFinite(beta) && beta > 0 && beta <= 1e6)) return this.host.refuse("beta is a positive number");
    const a = this.build(coin, interval, count);
    const b = this.build(legB, interval, count);
    const at = new Map<number, number>();
    (b.bars.time as number[]).forEach((t, j) => at.set(t, j));
    const value = (x: number | null, y: number | null): number | null => {
      if (x === null || y === null) return null;
      const v = mode === "ratio" ? x / y : mode === "diff" ? x - beta * y : ((x - y) / y) * 10_000;
      return Number.isFinite(v) ? v : null;
    };
    const names = ["time", "open", "high", "low", "close", "volume"] as const;
    const bars: Record<string, (number | null)[]> = Object.fromEntries(names.map((name) => [name, []]));
    const hasFunding = a.bars.funding !== undefined;
    if (hasFunding) bars.funding = [];
    (a.bars.time as number[]).forEach((t, i) => {
      const j = at.get(t);
      if (j === undefined) return;
      const o = value(a.bars.open[i], b.bars.open[j]);
      const c = value(a.bars.close[i], b.bars.close[j]);
      bars.time.push(t);
      bars.open.push(o);
      bars.close.push(c);
      // two legs' highs are not reached at the same moment: the bar spans its open and its close
      bars.high.push(o === null || c === null ? null : Math.max(o, c));
      bars.low.push(o === null || c === null ? null : Math.min(o, c));
      bars.volume.push(null);
      if (hasFunding) {
        const fa = a.bars.funding?.[i] ?? null;
        const fb = b.bars.funding?.[j] ?? null;
        bars.funding.push(mode === "basis_bps" || fa === null ? fa : fa - beta * (fb ?? 0));
      }
    });
    if (bars.time.length < 2) return this.host.refuse("the two markets have no bars in common");
    const span = INTERVAL_MS[interval];
    const now = this.host.now();
    const closed = (bars.time as number[]).filter((t) => t + span <= now).length;
    const nameA = a.market.name;
    const nameB = b.market.name;
    const name = `${nameA} ${mode === "ratio" ? "/" : mode === "diff" ? (beta === 1 ? "-" : `- ${beta} x`) : "basis bps vs"} ${nameB}`;
    const takerBps = a.takerBps + b.takerBps;
    const builderBps = a.builderBps + b.builderBps;
    return {
      bars,
      funding: [],
      closed,
      takerBps,
      builderBps,
      market: {
        coin,
        name,
        interval: interval as ScriptMarket["interval"],
        spot: false,
        complete: false,
        taker_bps: takerBps,
        maker_bps: a.market.maker_bps + b.market.maker_bps,
        builder_bps: builderBps,
        fees_source: a.market.fees_source,
        recorded: null,
        funding_rows: 0,
        spread: { leg_a: coin, leg_b: legB, mode, beta, legs: [a.market, b.market] },
      },
    };
  }

  /** The newest `count` bars of an imported file as a market's would be: every bar closed, the desk's default fee rates. */
  private buildImported(id: string, count: number): Built {
    const { dataset, bars: file } = this.host.dataset(id);
    const n = file.t.length;
    const from = Math.max(0, n - Math.max(count, 2));
    const cut = (values: number[]): (number | null)[] | null => (values.length === n ? values.slice(from).map(finite) : null);
    const bars: Record<string, (number | null)[]> = {
      time: file.t.slice(from),
      open: file.o.slice(from),
      high: file.h.slice(from),
      low: file.l.slice(from),
      close: file.c.slice(from),
      volume: cut(file.v) ?? new Array(n - from).fill(null),
    };
    const buy = cut(file.buy);
    const sell = cut(file.sell);
    if (buy && sell) {
      bars.buy_vol = buy;
      bars.sell_vol = sell;
    }
    const oi = cut(file.oi);
    if (oi) bars.oi = oi;
    const funding = cut(file.funding);
    if (funding) bars.funding = funding;
    const takerBps = 4.5;
    const builderBps = 0;
    return {
      bars,
      funding: [],
      closed: n - from,
      takerBps,
      builderBps,
      market: {
        coin: dataset.id,
        name: `${dataset.name} (imported)`,
        interval: null,
        interval_ms: dataset.interval_ms,
        spot: false,
        complete: from === 0,
        taker_bps: takerBps,
        maker_bps: 1.5,
        builder_bps: builderBps,
        fees_source: "default rates: an imported file belongs to no market of the account",
        recorded: null,
        funding_rows: 0,
        imported: dataset,
      } as unknown as ScriptMarket,
    };
  }

  private closedOnly(built: Built): Built {
    const bars: Record<string, (number | null)[]> = {};
    for (const [name, series] of Object.entries(built.bars)) bars[name] = series.slice(0, built.closed);
    return { ...built, bars };
  }

  private answer(output: Json, built: Built): Json {
    return { ...output, time: built.bars.time, market: built.market, closed: Math.min(built.closed, built.bars.time.length) };
  }

  // ---- routes ----

  /** `POST /api/script/run` */
  private run(body: Json): unknown {
    const engine = this.engine();
    const source = this.text(body, "source");
    const coin = this.text(body, "coin");
    const interval = this.interval(body);
    const built = this.buildFor(body, coin, interval, this.count(body));
    const out = engine.call({ op: "run", source, bars: built.bars, inputs: this.inputs(body) }) as Json;
    return this.answer(out, built);
  }

  /** `POST /api/script/bars`: a market's history as a script sees it. */
  private barsRoute(body: Json): unknown {
    const coin = this.text(body, "coin");
    const interval = this.interval(body);
    const built = this.buildFor(body, coin, interval, this.count(body));
    const { time, open, high, low, close, volume, buy_vol, sell_vol, oi, funding, mark, oracle } = built.bars;
    return { time, open, high, low, close, volume, buy_vol: buy_vol ?? [], sell_vol: sell_vol ?? [], oi: oi ?? [], funding: funding ?? [], mark: mark ?? [], oracle: oracle ?? [], market: built.market, closed: built.closed };
  }

  /** `POST /api/script/backtest` */
  private backtest(body: Json): unknown {
    const engine = this.engine();
    const source = this.text(body, "source");
    const coin = this.text(body, "coin");
    const interval = this.interval(body);
    const built = this.closedOnly(this.buildFor(body, coin, interval, this.count(body)));
    let config: Record<string, unknown>;
    try {
      config = backtestConfig((body.config ?? {}) as BacktestConfigIn, built.takerBps, built.builderBps);
    } catch (error) {
      return this.host.refuse((error as Error).message);
    }
    const answer = engine.call({ op: "backtest", source, bars: built.bars, inputs: this.inputs(body), config, funding: built.funding }) as Json;
    const output = this.answer(answer.output as Json, built);
    return answer.report ? { output, report: answer.report, csv: answer.csv } : { output, report: null };
  }

  // ---- saved scripts ----

  /** `GET /api/scripts` */
  list(): SavedScript[] {
    return this.saved.map((script) => ({ ...script }));
  }

  /** `POST /api/scripts/save`: a script of the same name (letter case aside) is replaced. */
  private save(body: Json): unknown {
    const name = typeof body.name === "string" ? body.name : "";
    const problem = scriptNameProblem(name);
    if (problem) this.host.refuse(problem);
    const source = typeof body.source === "string" ? body.source : "";
    if (new TextEncoder().encode(source).length > MAX_SOURCE_BYTES) this.host.refuse(`a script is at most ${MAX_SOURCE_BYTES / 1024} KiB`);
    const clean = name.trim();
    const at = this.saved.findIndex((script) => lower(script.name) === lower(clean));
    if (at < 0 && this.saved.length >= MAX_SCRIPTS) this.host.refuse(`at most ${MAX_SCRIPTS} scripts are kept`);
    const entry: SavedScript = { name: clean, source: stripSchemaLine(source), saved_ms: this.host.now() };
    if (at >= 0) this.saved.splice(at, 1);
    this.saved.push(entry);
    this.saved.sort((a, b) => lower(a.name).localeCompare(lower(b.name)));
    return { scripts: this.list() };
  }

  /** `POST /api/scripts/remove` */
  private remove(body: Json): unknown {
    const name = typeof body.name === "string" ? body.name : "";
    const problem = scriptNameProblem(name);
    if (problem) this.host.refuse(problem);
    const at = this.saved.findIndex((script) => lower(script.name) === lower(name.trim()));
    if (at < 0) this.host.refuse(`there is no script ${name.trim()}`);
    this.saved.splice(at, 1);
    return { scripts: this.list() };
  }

  // ---- strategies ----

  views(): StrategyView[] {
    return this.strategies.map((s) => this.view(s));
  }

  private view(s: Strategy): StrategyView {
    return { ...s.view, limits: { ...s.view.limits }, actions: s.view.actions.map((a) => ({ ...a })) };
  }

  private limits(raw: unknown): StrategyLimits {
    const refuse = (message: string): never => this.host.refuse(message);
    if (!raw || typeof raw !== "object") return refuse("a strategy runs only with all three limits: max_notional_usd, max_trades_per_hour and kill_on_drawdown_usd");
    const l = raw as Json;
    for (const key of ["max_notional_usd", "max_trades_per_hour", "kill_on_drawdown_usd"]) if (typeof l[key] !== "number") refuse("a strategy runs only with all three limits: max_notional_usd, max_trades_per_hour and kill_on_drawdown_usd");
    const notional = l.max_notional_usd as number;
    const trades = l.max_trades_per_hour as number;
    const kill = l.kill_on_drawdown_usd as number;
    if (!(Number.isFinite(notional) && notional >= MIN_ORDER_USD && notional <= MAX_NOTIONAL_USD)) refuse(`max_notional_usd is $${MIN_ORDER_USD} to $${MAX_NOTIONAL_USD}`);
    if (!(Number.isInteger(trades) && trades >= 1 && trades <= MAX_TRADES_PER_HOUR)) refuse(`max_trades_per_hour is 1 to ${MAX_TRADES_PER_HOUR}`);
    if (!(Number.isFinite(kill) && kill > 0)) refuse("kill_on_drawdown_usd is a loss above $0");
    return { max_notional_usd: notional, max_trades_per_hour: trades, kill_on_drawdown_usd: kill };
  }

  /** `POST /api/script/strategy/start` */
  private start(body: Json): unknown {
    const limits = this.limits(body.limits);
    const entry = body.entry;
    const exit = body.exit;
    if (body.mode !== undefined && body.mode !== "trade" && body.mode !== "propose") this.host.refuse(`mode is "trade" or "propose"`);
    const mode: StrategyMode = body.mode === "propose" ? "propose" : "trade";
    if (mode === "propose") {
      if (entry !== "smart_maker") this.host.refuse("Propose mode needs Smart Maker entries: a Scaled Entry or an IOC order cannot be a proposal (a proposal is a Smart Maker, a post-only limit or a Chase Exit). Pick Smart Maker, or run the strategy in Trade mode");
      if (exit !== "chase_close") this.host.refuse("Propose mode needs Chase Close exits: FLATTEN closes at market, which a proposal cannot ask for. Pick Chase Close (it is proposed as a Chase Exit, a passive close that never goes to market), or run the strategy in Trade mode");
    }
    if (entry !== "smart_maker" && entry !== "scaled" && entry !== "ioc") this.host.refuse(`entry is "smart_maker", "scaled" or "ioc"`);
    if (exit !== "chase_close" && exit !== "flatten") this.host.refuse(`exit is "chase_close" or "flatten"`);
    const order = body.order_usd === undefined || body.order_usd === null ? null : Number(body.order_usd);
    if (order !== null && !(Number.isFinite(order) && order >= MIN_ORDER_USD && order <= limits.max_notional_usd)) this.host.refuse("order_usd is $10 to the strategy's max_notional_usd");
    const name = this.text(body, "name").trim().slice(0, 48);
    if (name === "") this.host.refuse("a strategy needs a name");
    const source = this.text(body, "source");
    const coin = this.text(body, "coin");
    const interval = this.interval(body);
    const engine = this.engine();
    // the script must run and raise signals on this market now
    const built = this.closedOnly(this.build(coin, interval, EVAL_BARS));
    const inputs = this.inputs(body);
    const out = engine.call({ op: "run", source, bars: built.bars, inputs }) as unknown as ScriptOutput;
    if (out.error) this.host.refuse(`the script does not run: ${out.error.line}:${out.error.col}: ${out.error.message}`);
    if (mode === "propose") {
      if (out.settings.take_profit_pct !== undefined && out.settings.take_profit_pct !== null) this.host.refuse("the script sets take_profit_pct: a proposal carries an exchange stop but no take-profit. Take it out of the script and let exit_long / exit_short close the trade, or run the strategy in Trade mode");
      if (typeof out.settings.stop_loss_pct === "number" && out.settings.stop_loss_pct >= 50) this.host.refuse("the script's stop_loss_pct is 50% or more: a proposal's stop is below 50%");
    }
    const running = this.strategies.filter((s) => s.view.status === "running");
    if (running.length >= MAX_STRATEGIES) this.host.refuse(`at most ${MAX_STRATEGIES} strategies run at once`);
    if (running.some((s) => s.view.coin === coin)) this.host.refuse("a strategy already trades this market");
    const now = this.host.now();
    const span = INTERVAL_MS[interval];
    const strategy: Strategy = {
      source,
      inputs,
      settings: out.settings,
      trades: [],
      entryAsk: null,
      exitAsk: null,
      evidence: "",
      view: {
        id: Math.max(0, ...this.strategies.map((s) => s.view.id)) + 1,
        name,
        coin,
        interval: interval as StrategyView["interval"],
        entry,
        exit,
        limits,
        order_usd: order ?? out.settings.order_usd ?? null,
        mode,
        status: "running",
        reason: null,
        started_ms: now,
        // the bars closed before the start are history, not signals
        last_bar_ms: Math.floor(now / span) * span - span,
        evaluations: 0,
        pnl: 0,
        peak_pnl: 0,
        position: 0,
        actions: [],
      },
    };
    this.strategies.push(strategy);
    return this.view(strategy);
  }

  /** `POST /api/script/strategy/stop` */
  private stop(body: Json): unknown {
    const id = Number(body.id);
    const strategy = this.strategies.find((s) => s.view.id === id);
    if (!strategy) this.host.refuse(`there is no strategy ${String(body.id)}`);
    const s = strategy as Strategy;
    if (body.flatten === true && s.view.mode === "propose") this.host.refuse("a strategy in Propose mode places nothing itself, Stop & flatten included: stop it, then close the position with CHASE EXIT or FLATTEN on the desk");
    if (s.view.status === "running") this.end(s, "stopped", body.flatten === true ? "stopped by you; its position was flattened" : "stopped by you; its position stays", body.flatten === true);
    return this.view(s);
  }

  /** CANCEL ALL and FLATTEN ALL stop every strategy; the positions are the caller's. */
  stopAll(reason: string) {
    for (const s of this.strategies) if (s.view.status === "running") this.end(s, "stopped", reason, false);
  }

  private note(s: Strategy, barMs: number, action: string, detail: string, ok: boolean) {
    s.view.actions.push({ t_ms: this.host.now(), bar_ms: barMs, action, detail, ok } satisfies StrategyAction);
    if (s.view.actions.length > ACTIONS_KEPT) s.view.actions.shift();
  }

  private end(s: Strategy, status: StrategyStatus, reason: string, flatten: boolean, keepAsk = false) {
    // a strategy that proposes takes back what it asked for (not the loss limit's own exit proposal) and closes nothing itself
    if (s.view.mode === "propose") {
      for (const ask of [s.entryAsk, keepAsk ? null : s.exitAsk]) if (ask) this.host.withdraw?.(s.view.name, ask.id, "the strategy ended");
      s.entryAsk = null;
      if (!keepAsk) s.exitAsk = null;
    } else if (flatten && this.host.position(s.view.coin).szi !== 0) {
      try {
        this.note(s, s.view.last_bar_ms, "flatten", this.host.flatten(s.view.coin), true);
      } catch (error) {
        this.note(s, s.view.last_bar_ms, "flatten", (error as Error).message, false);
      }
    }
    this.refresh(s);
    s.view.status = status;
    s.view.reason = reason;
  }

  private refresh(s: Strategy) {
    const position = this.host.position(s.view.coin);
    s.view.position = position.szi;
    s.view.pnl = this.host.pnlSince(s.view.coin, s.view.started_ms);
    s.view.peak_pnl = Math.max(s.view.peak_pnl, s.view.pnl);
  }

  /** A running strategy on one tick: its P&L and kill line, and the bar that has just closed. */
  private evaluate(s: Strategy) {
    const { view } = s;
    const now = this.host.now();
    if (this.tickNo % 4 === 0) {
      this.refresh(s);
      if (view.mode === "propose") this.reconcile(s);
      if (view.peak_pnl - view.pnl >= view.limits.kill_on_drawdown_usd && view.mode === "propose") {
        this.killAsk(s);
        return;
      }
      if (view.peak_pnl - view.pnl >= view.limits.kill_on_drawdown_usd) {
        this.note(s, view.last_bar_ms, "kill", `P&L $${view.pnl.toFixed(2)} is $${(view.peak_pnl - view.pnl).toFixed(2)} below its best of $${view.peak_pnl.toFixed(2)}: flattening`, true);
        this.end(s, "killed", `lost $${(view.peak_pnl - view.pnl).toFixed(2)} from its best P&L: the position was flattened and the strategy stopped`, true);
        return;
      }
    }
    const span = INTERVAL_MS[view.interval];
    const barMs = Math.floor(now / span) * span - span;
    if (barMs <= view.last_bar_ms || now < barMs + span + AFTER_CLOSE_MS) return;
    view.last_bar_ms = barMs;
    view.evaluations += 1;
    const engine = scriptEngine();
    if (!engine) return;
    const built = this.closedOnly(this.build(view.coin, view.interval, EVAL_BARS));
    const out = engine.call({ op: "run", source: s.source, bars: built.bars, inputs: s.inputs }) as unknown as ScriptOutput;
    if (out.error) {
      this.note(s, barMs, "skipped", `the script does not run: ${out.error.line}:${out.error.col}: ${out.error.message}`, false);
      this.end(s, "failed", `the script stopped running: ${out.error.message}`, false);
      return;
    }
    const last = built.bars.time.length - 1;
    if (last < 0 || built.bars.time[last] !== barMs) {
      this.note(s, barMs, "skipped", "the bar is not in the history yet", false);
      return;
    }
    const raised = (list: number[]) => list.includes(last);
    if (view.mode === "propose") s.evidence = this.evidence(out, last, Number(built.bars.close[last]), barMs, span);
    this.act(s, barMs, { enterLong: raised(out.signals.enter_long), exitLong: raised(out.signals.exit_long), enterShort: raised(out.signals.enter_short), exitShort: raised(out.signals.exit_short) });
    this.refresh(s);
  }

  // ---- Propose mode: what a strategy asks the queue, and how it follows what became of it (crates/kerf/src/script_runner.rs)

  /** The signal's numbers, as a proposal says them: the bar, its close and what the script plots. */
  private evidence(out: ScriptOutput, last: number, close: number, barMs: number, span: number): string {
    const closed = new Date(barMs + span).toISOString().slice(0, 16).replace("T", " ");
    const plots = out.plots
      .filter((plot) => plot.kind === "line" || plot.kind === "histogram")
      .map((plot) => [plot.name, plot.values[last]] as const)
      .filter((pair): pair is readonly [string, number] => typeof pair[1] === "number" && Number.isFinite(pair[1]))
      .slice(0, 4)
      .map(([name, value]) => `, ${name} ${value.toFixed(4)}`)
      .join("");
    return `bar that closed ${closed} UTC: close ${close}${plots}`;
  }

  private reason(s: Strategy, action: string): string {
    return `${s.view.name}: ${action} on the ${s.view.interval} ${s.evidence}`;
  }

  private proposedWords(what: string, got: { id: string; status: string }): string {
    return `proposed ${what} (${got.id}), ${got.status === "executed" ? "confirmed at once by the PAPER auto-confirm" : "waiting for a person"}`;
  }

  private withdrawEntry(s: Strategy) {
    if (!s.entryAsk) return;
    this.host.withdraw?.(s.view.name, s.entryAsk.id, "the strategy no longer wants it");
    s.entryAsk = null;
  }

  private askEntry(s: Strategy, barMs: number, action: string, usd: number) {
    try {
      const got = this.host.propose!({ name: s.view.name, coin: s.view.coin, side: action === "enter_long" ? "buy" : "sell", size_usd: usd, method: "smart_maker", ...(s.settings.stop_loss_pct ? { stop_pct: s.settings.stop_loss_pct } : {}), reason: this.reason(s, action) });
      s.trades.push(this.host.now());
      s.entryAsk = { id: got.id, barMs, action, task: got.task_id };
      this.note(s, barMs, action, this.proposedWords(`$${usd.toFixed(2)} by Smart Maker`, got), true);
    } catch (error) {
      this.note(s, barMs, action, (error as Error).message, false);
    }
  }

  private askExit(s: Strategy, barMs: number, action: string, skip: (action: string, why: string) => void) {
    if (s.exitAsk) return skip(action, "an exit it asked for is still waiting or working");
    const busy = this.host.busy(s.view.coin);
    if (busy) return skip(action, busy);
    if (!this.tradeBudget(s)) return skip(action, `at most ${s.view.limits.max_trades_per_hour} trades an hour`);
    this.withdrawEntry(s);
    try {
      const got = this.host.propose!({ name: s.view.name, coin: s.view.coin, side: this.host.position(s.view.coin).szi < 0 ? "buy" : "sell", whole_position: true, method: "chase_exit", reason: this.reason(s, action) });
      s.trades.push(this.host.now());
      s.exitAsk = { id: got.id, barMs, action, task: got.task_id };
      this.note(s, barMs, action, this.proposedWords("a Chase Exit of the whole position", got), true);
    } catch (error) {
      this.note(s, barMs, action, (error as Error).message, false);
    }
  }

  /** The loss limit of a strategy that proposes: it stops, and asks for the exit with the longest time a proposal may wait. It closes nothing itself. */
  private killAsk(s: Strategy) {
    const { view } = s;
    const down = (view.peak_pnl - view.pnl).toFixed(2);
    this.withdrawEntry(s);
    if (s.exitAsk) this.host.withdraw?.(view.name, s.exitAsk.id, "the loss limit stopped the strategy");
    s.exitAsk = null;
    const lead = `down $${down} from its best ($${view.peak_pnl.toFixed(2)}): stopped`;
    let ok = true;
    let detail = `${lead}, it holds no position`;
    const szi = this.host.position(view.coin).szi;
    if (szi !== 0) {
      try {
        const got = this.host.propose!({ name: view.name, coin: view.coin, side: szi < 0 ? "buy" : "sell", whole_position: true, method: "chase_exit", ttl_seconds: 300, reason: `loss limit: down $${down} from its best ($${view.peak_pnl.toFixed(2)}), the limit is $${view.limits.kill_on_drawdown_usd.toFixed(2)}. The strategy has stopped; this closes its position` });
        s.exitAsk = { id: got.id, barMs: view.last_bar_ms, action: "kill", task: got.task_id };
        detail = `${lead}. Proposed a Chase Exit of the whole position (${got.id}): confirm it on the desk to close`;
      } catch (error) {
        ok = false;
        detail = `${lead}, no exit proposed (${(error as Error).message}); the position stays until you close it`;
      }
    }
    this.note(s, view.last_bar_ms, "kill", detail, ok);
    this.end(s, "killed", `lost $${down} from its best, the limit is $${view.limits.kill_on_drawdown_usd.toFixed(2)}. It places nothing itself: the position stays until you confirm the proposed exit or close it`, false, true);
  }

  /** On every poll the proposals the strategy has in flight are read from the queue, and what it believes follows: confirmed and working, or never happened. */
  private reconcile(s: Strategy) {
    const read = (ask: Ask | null, what: string): Ask | null => {
      if (!ask) return null;
      const got = this.host.proposalOf?.(s.view.name, ask.id) ?? null;
      if (!got) {
        this.note(s, ask.barMs, "cancelled", `${ask.action} ${ask.id}: the desk no longer holds it`, false);
        return null;
      }
      if (got.status === "pending") return ask;
      if (got.status === "executed") {
        if (ask.task === null) this.note(s, ask.barMs, "confirmed", `${ask.action} ${ask.id} confirmed: its ${what} is working`, true);
        // it filled or ended: the position says which, and nothing is in flight
        return got.task_active ? { ...ask, task: got.task_id } : null;
      }
      this.note(s, ask.barMs, got.status === "failed" ? "refused" : got.status, `${ask.action} ${ask.id}: ${got.status_reason ?? "it ended"}`, false);
      return null;
    };
    s.entryAsk = read(s.entryAsk, "Smart Maker");
    s.exitAsk = read(s.exitAsk, "Chase Exit");
  }

  private tradeBudget(s: Strategy): boolean {
    const hour = this.host.now() - HOUR_MS;
    s.trades = s.trades.filter((t) => t > hour);
    return s.trades.length < s.view.limits.max_trades_per_hour;
  }

  private act(s: Strategy, barMs: number, want: { enterLong: boolean; exitLong: boolean; enterShort: boolean; exitShort: boolean }) {
    const { view } = s;
    const position = () => this.host.position(view.coin).szi;
    const skip = (action: string, why: string) => this.note(s, barMs, "skipped", `${action}: ${why}`, false);
    const propose = view.mode === "propose";
    const leave = (action: string) => {
      if (propose) return this.askExit(s, barMs, action, skip);
      const busy = this.host.busy(view.coin);
      if (busy) return skip(action, busy);
      if (!this.tradeBudget(s)) return skip(action, `at most ${view.limits.max_trades_per_hour} trades an hour`);
      try {
        this.note(s, barMs, action, this.host.leave(view.coin, view.exit), true);
        s.trades.push(this.host.now());
      } catch (error) {
        this.note(s, barMs, action, (error as Error).message, false);
      }
    };
    const long = position() > 0;
    const short = position() < 0;
    // an exit, or an entry against the position (it reverses)
    if (long && (want.exitLong || (want.enterShort && !want.exitShort))) leave(want.exitLong ? "exit_long" : "exit_short");
    else if (short && (want.exitShort || (want.enterLong && !want.exitLong))) leave(want.exitShort ? "exit_short" : "exit_long");
    const entering = want.enterLong && !want.exitLong ? "enter_long" : want.enterShort && !want.exitShort ? "enter_short" : null;
    if (propose && s.entryAsk) {
      // an entry it asked for waits: an exit of its side, or the other side's entry, ends it; the same signal asks for nothing on top of it
      const longAsk = s.entryAsk.action === "enter_long";
      if (longAsk ? want.exitLong || (want.enterShort && !want.exitShort) : want.exitShort || (want.enterLong && !want.exitLong)) this.withdrawEntry(s);
      else return;
    }
    if (!entering || (want.enterLong && want.enterShort)) return;
    if (position() !== 0) return skip(entering, "the position is still open");
    const busy = this.host.busy(view.coin);
    if (busy) return skip(entering, busy);
    const usd = view.order_usd ?? s.settings.order_usd ?? Math.min(DEFAULT_ORDER_USD, view.limits.max_notional_usd);
    if (usd < MIN_ORDER_USD) return skip(entering, "the order is under $10");
    if (usd > view.limits.max_notional_usd) return skip(entering, `$${usd} would pass the max notional of $${view.limits.max_notional_usd}`);
    if (!this.tradeBudget(s)) return skip(entering, `at most ${view.limits.max_trades_per_hour} trades an hour`);
    if (propose) return this.askEntry(s, barMs, entering, usd);
    const stop = { ...(s.settings.stop_loss_pct ? { stop_pct: s.settings.stop_loss_pct } : {}), ...(s.settings.take_profit_pct ? { tp_pct: s.settings.take_profit_pct } : {}) };
    try {
      this.note(s, barMs, entering, this.host.enter(view.coin, entering === "enter_long", usd, view.entry, stop), true);
      s.trades.push(this.host.now());
    } catch (error) {
      this.note(s, barMs, entering, (error as Error).message, false);
    }
  }
}
