// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's answers to the Stage C routes of the core, in the core's shapes:
//
//   GET  /api/fills/history?coin=      the market's fills of the last days (crates/kerf/src/core_fill_history.rs)
//   GET  /api/positions/breakeven?coin= where BE would put the stop and what the round trip costs (core_breakeven.rs)
//   POST /api/accounts/discover         the sub-accounts of a master, with their balances and place in the desk (core_accounts.rs)
//   POST /api/copy/followers/add        one sub-account into the Multi-Account Desk, switched off (api_desks.rs)
//
// (`POST /api/positions/chase-exit` with a `fraction` is answered by ./sim.ts, which has had it since the exit button.) The history is
// made up, from the candles the chart shows: about forty fills of the market over the last days at prices inside the bars they sit in,
// opens and closes with the direction and the closed P&L the exchange lists, fees at the standard tier, the same list every time for
// the same seed; this session's own fills are in it once, marked as the session's. Owned by the Rust thread of Stage C; hooked into
// ./sim.ts. No DOM, erasable TypeScript only (no parameter properties).

import type { BreakevenPreviewAnswer, FillHistoryRow, FillsHistoryAnswer, SubAccountRow, SubAccountsBalances } from "../types";
import type { SimDesks } from "./desks.ts";
import { mulberry32 } from "./rng.ts";

type Json = Record<string, unknown>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WINDOW_MS = 30 * DAY_MS;

/** the one account the sandbox simulates, when none is bound */
const SANDBOX_ACCOUNT = "0x0000000000000000000000000000000000000000";
const SIM_NOTE = "simulated: the sandbox's fill history is made up for this market. The desk lists the fills Hyperliquid has for your account.";

/** The market as the history and the breakeven see it. */
export interface StageCMarket {
  coin: string;
  name: string;
  spot: boolean;
  /** price decimals and the tick */
  d: number;
  tick: number;
  szDecimals: number;
  lot: number;
  mid: number;
  takerBps: number;
  makerBps: number;
  builderBps: number;
}

export interface StageCCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** A fill of this session, as the sandbox's own desk made it. */
export interface StageCFill {
  id: number;
  t: number;
  px: number;
  sz: number;
  usd: number;
  isBuy: boolean;
  /** everything the fill paid, the builder's share included */
  fee: number;
  realized: number;
  liquidity: "maker" | "taker";
}

export interface StageCDeps {
  now: () => number;
  selected: () => string;
  refuse: (message: string, status?: number) => never;
  seed: () => number;
  /** the wallet bound to the page, if one is */
  bound: () => string | null;
  desks: SimDesks;
  /** the list of desks changed: the page hears it now */
  desksChanged: () => void;
  /** the account list changed: the page hears it now (the next `hello`) */
  announce: () => void;
  market: (coin: string) => StageCMarket | null;
  candles: (coin: string, interval: "1h") => StageCCandle[];
  position: (coin: string) => { szi: number; entry: number } | null;
  sessionFills: (coin: string) => StageCFill[];
}

/** The sub-accounts the simulated master has: obviously not addresses of anyone. The last one is a saved account of the sandbox. */
const SUBS = [
  { name: "Example scalps", address: "0x00000000000000000000000000000000000000a1", account_value: 29.78, spot_usdc: 0.22, equity_usd: 30, withdrawable_usd: 22.5 },
  { name: "Example carry", address: "0x00000000000000000000000000000000000000a2", account_value: 1250.5, spot_usdc: 400, equity_usd: 1650.5, withdrawable_usd: 1100.25 },
];
const SAVED_SUB = "0x00000000000000000000000000000000000000b1";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const hash32 = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
};

const round = (value: number, digits: number): number => Number(value.toFixed(digits));

/**
 * The fee rate the newest fills on the position's side paid, taken back until they make up `size`: what they were charged over their
 * notional. Null when the session's fills do not explain the position (it was opened before), as the core says it
 * (`paid_entry_rate` in core_breakeven.rs).
 */
export function paidEntryRate(fills: readonly StageCFill[], isLong: boolean, size: number): number | null {
  if (!(size > 0) || !Number.isFinite(size)) return null;
  let left = size;
  let fee = 0;
  let notional = 0;
  for (let i = fills.length - 1; i >= 0 && left > size * 1e-6; i -= 1) {
    const fill = fills[i];
    if (fill.isBuy !== isLong || !(fill.sz > 0)) continue;
    const take = Math.min(fill.sz, left);
    const share = take / fill.sz;
    fee += fill.fee * share;
    notional += fill.usd * share;
    left -= take;
  }
  return left <= size * 1e-3 && notional > 0 ? fee / notional : null;
}

// Node runs the sandbox in strip-only TypeScript mode: no parameter properties here.
export class SimStageC {
  private readonly deps: StageCDeps;

  constructor(deps: StageCDeps) {
    this.deps = deps;
  }

  handles(method: string, path: string): boolean {
    return (method === "GET" && (path === "/api/fills/history" || path === "/api/positions/breakeven")) || (method === "POST" && (path === "/api/accounts/discover" || path === "/api/copy/followers/add"));
  }

  request(method: string, path: string, body: Json, query: URLSearchParams): unknown {
    if (method === "GET" && path === "/api/fills/history") return this.history(this.coinOf(query));
    if (method === "GET" && path === "/api/positions/breakeven") return this.breakeven(this.coinOf(query));
    if (path === "/api/accounts/discover") return this.discover(body);
    if (path === "/api/copy/followers/add") return this.addFollower(body);
    return this.deps.refuse(`${path} is not simulated`, 404);
  }

  private coinOf(query: URLSearchParams): string {
    const coin = query.get("coin");
    return coin === null || coin === "" ? this.deps.refuse("Failed to deserialize query string: missing field `coin`") : coin;
  }

  private marketOf(coin: string): StageCMarket {
    return this.deps.market(coin) ?? this.deps.refuse(`unknown market ${coin}`);
  }

  // ---- the fills of a market over the last days ----

  history(coin: string): FillsHistoryAnswer {
    const m = this.marketOf(coin);
    const now = this.deps.now();
    const rows = [...this.past(m, now), ...this.session(m)].sort((a, b) => a.t_ms - b.t_ms || a.id.localeCompare(b.id));
    return { coin: m.coin, source: "exchange", account: this.deps.bound() ?? SANDBOX_ACCOUNT, from_ms: now - WINDOW_MS, fills: rows, truncated: false, note: SIM_NOTE };
  }

  /** This session's fills of the market, listed the way the exchange lists them: with the direction and the closed P&L. */
  private session(m: StageCMarket): FillHistoryRow[] {
    return this.deps.sessionFills(m.coin).map((fill) => ({
      id: String(fill.id),
      t_ms: fill.t,
      px: fill.px,
      sz: fill.sz,
      side: fill.isBuy ? ("buy" as const) : ("sell" as const),
      dir: m.spot ? (fill.isBuy ? "Buy" : "Sell") : fill.realized !== 0 ? (fill.isBuy ? "Close Short" : "Close Long") : fill.isBuy ? "Open Long" : "Open Short",
      fee_usd: round(fill.fee, 6),
      closed_pnl: round(fill.realized, 4),
      oid: 900_000_000 + fill.id,
      maker: fill.liquidity === "maker",
      session: true,
    }));
  }

  /**
   * Forty fills or so of the last five days, the same ones all day: hours of the days before today picked by a seeded shuffle, a few of
   * today's, each at a price inside its hourly bar of the chart, opening and closing a position the way a scalper's day goes.
   */
  private past(m: StageCMarket, now: number): FillHistoryRow[] {
    const bars = new Map<number, StageCCandle>();
    for (const bar of this.deps.candles(m.coin, "1h")) bars.set(bar.t, bar);
    const rnd = mulberry32((this.deps.seed() ^ hash32(m.coin) ^ 0x5bd1e995) >>> 0);
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    // 120 hours before today's midnight, picked from by a shuffle that does not depend on the clock; today's own 24 apart
    const slots: number[] = [];
    const earlier = Array.from({ length: 120 }, (_, j) => today - (120 - j) * HOUR_MS);
    for (let i = earlier.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rnd() * (i + 1));
      [earlier[i], earlier[j]] = [earlier[j], earlier[i]];
    }
    slots.push(...earlier.slice(0, 36));
    const later = Array.from({ length: 24 }, (_, j) => today + j * HOUR_MS);
    for (let i = later.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rnd() * (i + 1));
      [later[i], later[j]] = [later[j], later[i]];
    }
    slots.push(...later.slice(0, 4));
    slots.sort((a, b) => a - b);

    const out: FillHistoryRow[] = [];
    const base = hash32(m.coin) % 1000;
    let held = 0;
    let entry = 0;
    for (const hour of slots) {
      const bar = bars.get(hour);
      // the draws are taken whether or not the fill is kept, so that one that is left out does not move the ones after it
      const inHour = rnd();
      const place = rnd();
      const sizeDraw = rnd();
      const scale = rnd();
      const kind = rnd();
      const makerDraw = rnd();
      const t = bar ? bar.t + Math.floor(inHour * (HOUR_MS - 2_000)) : 0;
      if (!bar || t > now - 10 * 60_000) continue;
      const px = round(Math.round((bar.l + (bar.h - bar.l) * (0.05 + 0.9 * place)) / m.tick) * m.tick, m.d);
      if (!(px > 0)) continue;
      const unit = round(((250 + sizeDraw * 1_250) / px) * (0.8 + 0.4 * scale), m.szDecimals);
      let isBuy: boolean;
      let sz: number;
      if (Math.abs(held) < m.lot / 2) {
        // flat: a position opens (a spot pair only ever buys)
        isBuy = m.spot ? true : kind < 0.55;
        sz = unit;
      } else if (kind < 0.62) {
        // part or all of it closes
        isBuy = held < 0;
        sz = makerDraw < 0.5 ? Math.abs(held) : round(Math.abs(held) / 2, m.szDecimals);
      } else if (kind < 0.8) {
        // it is added to
        isBuy = held > 0;
        sz = round(unit / 2, m.szDecimals);
      } else {
        isBuy = held < 0;
        sz = Math.abs(held);
      }
      if (!(sz >= m.lot / 2)) continue;
      const signed = isBuy ? sz : -sz;
      const closing = held !== 0 && Math.sign(held) !== Math.sign(signed) ? Math.min(sz, Math.abs(held)) : 0;
      const closedPnl = closing > 0 ? (px - entry) * closing * Math.sign(held) : 0;
      if (closing === 0) entry = held === 0 ? px : (entry * Math.abs(held) + px * sz) / (Math.abs(held) + sz);
      held = round(held + signed, m.szDecimals);
      if (Math.abs(held) < m.lot / 2) held = 0;
      const maker = closing > 0 ? makerDraw < 0.45 : makerDraw < 0.7;
      // KERF's fee on the resting fills alone (the post-only orders of its algorithms), never on a spot buy
      const bpsFee = (maker ? m.makerBps : m.takerBps) + (!maker || (m.spot && isBuy) ? 0 : m.builderBps);
      const dir = m.spot ? (isBuy ? "Buy" : "Sell") : closing > 0 ? (signed > 0 ? "Close Short" : "Close Long") : signed > 0 ? "Open Long" : "Open Short";
      out.push({
        id: String(7_000_000_000 + base * 1_000 + out.length * 7),
        t_ms: t,
        px,
        sz,
        side: isBuy ? "buy" : "sell",
        dir,
        fee_usd: round((px * sz * bpsFee) / 10_000, 6),
        closed_pnl: round(closedPnl, 4),
        oid: 800_000_000 + base * 1_000 + out.length * 5,
        maker,
        session: false,
      });
    }
    return out;
  }

  // ---- BE, before it is pressed ----

  /** What the stop of `BE` would be and cost: the account's own taker rate on the way out (a stop carries no builder code), what the opening fills paid on the way in. */
  breakeven(coin: string): BreakevenPreviewAnswer {
    const m = this.marketOf(coin);
    const taker = m.takerBps / 10_000;
    const view: BreakevenPreviewAnswer = {
      coin,
      entry_px: 0,
      stop_px: 0,
      buffer_bps: 0,
      // with no position yet: both ways taker, the dearest case
      round_trip_bps: taker * 2 * 10_000,
      fee_tier: "standard",
      ok: false,
      problem: null,
      entry_fee_bps: taker * 10_000,
      exit_fee_bps: taker * 10_000,
      builder_bps: 0,
      entry_fee_known: false,
    };
    const pos = this.deps.position(coin);
    if (m.spot || !pos || pos.szi === 0) {
      view.problem = "no position on this market";
      return view;
    }
    const isLong = pos.szi > 0;
    const paid = paidEntryRate(this.deps.sessionFills(coin), isLong, Math.abs(pos.szi));
    // the way in may have been a taker fill: unless the fills say otherwise it is assumed to be
    const feeIn = Math.min(0.05, Math.max(0, paid ?? taker));
    const feeOut = Math.min(0.05, Math.max(0, taker));
    const raw = isLong ? (pos.entry * (1 + feeIn)) / (1 - feeOut) : (pos.entry * (1 - feeIn)) / (1 + feeOut);
    const ticks = raw / m.tick;
    const level = round((isLong ? Math.ceil(ticks - 1e-9) : Math.floor(ticks + 1e-9)) * m.tick, m.d);
    view.entry_px = pos.entry;
    view.stop_px = level;
    view.buffer_bps = Math.abs(level / pos.entry - 1) * 10_000;
    view.entry_fee_bps = (paid ?? taker) * 10_000;
    view.exit_fee_bps = taker * 10_000;
    view.round_trip_bps = (feeIn + feeOut) * 10_000;
    view.entry_fee_known = paid !== null;
    const shown = (value: number): string => String(Math.round(value * 1e6) / 1e6);
    if (isLong ? m.mid <= level : m.mid >= level) {
      view.problem = `the ${isLong ? "long" : "short"} is not far enough in profit for a breakeven stop: breakeven after fees is ${shown(level)}, the mark is ${shown(m.mid)} - a stop there would close it at once`;
    } else {
      view.ok = true;
    }
    return view;
  }

  // ---- the sub-accounts of a master ----

  discover(body: Json): SubAccountsBalances {
    const master = typeof body.master === "string" ? body.master : "";
    if (!ADDRESS.test(master)) this.deps.refuse(`"${master.slice(0, 64)}" is not an account address (0x followed by 40 hex digits)`);
    const desks = this.deps.desks;
    const rows: SubAccountRow[] = SUBS.map((sub) => ({ ...sub, saved: desks.isSaved(sub.address), in_group: desks.inGroup(sub.address) }));
    // one of the sandbox's saved accounts is a sub-account of this master too: listed with its paper balance
    const saved = desks.accounts.find((account) => account.address === SAVED_SUB);
    if (saved) {
      rows.push({ name: saved.name, address: saved.address, account_value: saved.balance, spot_usdc: 0, equity_usd: saved.balance, withdrawable_usd: saved.balance, saved: true, in_group: desks.inGroup(saved.address) });
    }
    return { master: master.toLowerCase(), sub_accounts: rows };
  }

  addFollower(body: Json): unknown {
    const asked = typeof body.address === "string" ? body.address.trim().toLowerCase() : "";
    const known = SUBS.find((sub) => sub.address === asked);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    // an account of the simulated master is saved under the name it was given (or the one it has), with its balance as its paper balance
    const account = known || name ? { name: name || known?.name || "", balance: known?.equity_usd ?? 1_000 } : null;
    const saved = this.deps.desks.addFollower(body.address, account);
    if (saved) this.deps.announce();
    this.deps.desksChanged();
    return this.deps.desks.copyAnswer();
  }
}
