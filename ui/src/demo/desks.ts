// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's second desk and its Multi-Account Desk (Copy / Lead): the same routes and words as the real desk
// (`GET /api/desks`, `POST /api/desks/start`, `/stop`, `GET /api/copy`, `POST /api/copy/config`,
// `/start`, `/stop`, `/preview`, `/flatten-all`), over simulated desks. Simplifications, on purpose: the desk on screen is the
// one that trades (its fills come from ./sim.ts), a desk in the background is a paper account that
// takes only the orders the copy sends it, and an order is filled at the touch at once. What a
// follower's desk does with a copied order is the real one's rule (crates/kerf/src/core_copy.rs):
// the closing part is reduce-only and the leader's part of what the copy opened, the opening part is clipped by the
// largest order and the largest position, and under $10 nothing is sent and the log says so. The
// settings are checked by the very function the page uses (../desks.ts). The group's daily loss limit
// counts the day of the sandbox's clock (realized after fees plus unrealized, all armed accounts); at the
// limit the copy stops, every account cancels and, by the setting, flattens, and the report says so
// account by account. A desk in the sandbox is in PAPER, so none lacks an agent. No DOM, erasable
// TypeScript only.

import { addressOf, checkCopyConfig, copyDesksRefusal, DESKS_LIMIT_WHY, groupOf, MAX_DESKS, MAX_FOLLOWERS, MAX_SLIPPAGE_BPS, MIN_COPY_ORDER_USD, MIN_SLIPPAGE_BPS, shortCopyAddress } from "../desks.ts";
import { armingRefusal, groupLacks } from "../multiDesk.ts";
import { sizeForUsd } from "../order.ts";
import type { CopyConfig, CopyEvent, CopyEventKind, CopyFollower, CopyGroupLimits, CopyPreview, CopyStatus, DayFigure, DeskRow, DeskSummary, DesksFeed, GroupOutcome, GroupReport, PreviewRow, PreviewVerdict } from "../types";

/** Events of the copy kept for the page to show (newest first). */
const COPY_EVENTS = 100;
/** Fills of the leader that arrive within this long of each other, on one market and side, are copied as one order. */
export const COPY_BATCH_MS = 150;
const DEFAULT_SLIPPAGE_BPS = 30;
const NETWORK = "mainnet" as const;

/** A saved account of the sandbox that can run a desk in the background, with its paper balance. */
export interface SimAccount {
  address: string;
  name: string;
  balance: number;
}

/** A market as a copied order sees it. */
export interface SimQuote {
  coin: string;
  name: string;
  spot: boolean;
  bid: number;
  ask: number;
  mid: number;
  /** price decimals and size decimals */
  d: number;
  szDecimals: number;
  takerBps: number;
  builderBps: number;
}

/** What the desks need of the simulated core that is on screen. */
export interface DesksHost {
  now(): number;
  refuse(message: string): never;
  /** the desk on screen, as its row of the list (the copy role is added here) */
  shown(): Omit<DeskSummary, "copy_lead">;
  /** a market's touch; null for an unknown one */
  quote(coin: string): SimQuote | null;
  /** FLATTEN ALL of the desk on screen: how many positions it closed (absent: none) */
  flatten?(): number;
  /** CANCEL ALL of the desk on screen (absent: nothing to cancel) */
  cancel?(): void;
}

/** A fill of the leader's desk, as a copier sees it. */
export interface LeaderFill {
  tid: number;
  coin: string;
  isBuy: boolean;
  sz: number;
  /** the signed position on the market just before the fill */
  startPosition: number;
  timeMs: number;
  spot: boolean;
  /** what the fill realized less its fees (absent: nothing) */
  net?: number;
}

/** The part of a fill that closed the position it started from, and the part that opened (or added to) one. */
export function splitFill(fill: Pick<LeaderFill, "isBuy" | "sz" | "startPosition">): { reduce: number; open: number } {
  const against = (fill.startPosition > 0 && !fill.isBuy) || (fill.startPosition < 0 && fill.isBuy);
  const reduce = against ? Math.min(fill.sz, Math.abs(fill.startPosition)) : 0;
  return { reduce, open: Math.max(fill.sz - reduce, 0) };
}

/** The part of its position the leader closed, 0 to 1 (`CopyBatch::part`). */
export function partOf(reduce: number, from: number): number {
  return reduce <= 0 ? 0 : from <= 0 ? 1 : Math.min(reduce / from, 1);
}

/** What a copier asks a follower desk to trade. */
export interface CopyOrder {
  coin: string;
  isBuy: boolean;
  /** size that only reduces the follower's position (coins) */
  reduceSz: number;
  /** size that opens or adds (coins) */
  openSz: number;
  slippageBps: number;
  maxOrderUsd: number | null;
  maxPositionUsd: number | null;
  source: string;
}

export interface PlannedCopy {
  reduce: number;
  open: number;
  limitPx: number;
  /** what was left out or cut, and why */
  skipped: string[];
}

const wire = (value: number, decimals: number): string => String(Number(value.toFixed(decimals)));

/** How much of the leader's fill a follower copies, and in the core's words (`ratio_of` in crates/kerf/src/desks.rs). */
export function ratioOf(follower: CopyFollower, leaderEquity: number | null, own: number | null): { value: number; words: string } | { error: string } {
  if (follower.sizing.mode === "fixed") return { value: follower.sizing.value, words: `${Number(follower.sizing.value.toFixed(4))}x of every fill` };
  if (leaderEquity !== null && own !== null && leaderEquity > 0 && own > 0) return { value: own / leaderEquity, words: `equity share ${((own / leaderEquity) * 100).toFixed(1)}% (its $${own.toFixed(2)} over the leader's $${leaderEquity.toFixed(2)})` };
  return { error: "the equity of the leader or of this follower is not known yet" };
}
/** a size rounded down to the lot, never up */
const roundSz = (value: number, decimals: number): number => Math.floor(value * 10 ** decimals + 1e-9) / 10 ** decimals;

/**
 * The order a follower's desk makes of a copier's request (`Core::copy_order`): the closing part is
 * only what the follower holds against the order's side, an under-$10 close is dropped unless it
 * closes everything, the opening part is cut to the largest order and the largest position, and an
 * open under $10 is dropped. Throws the core's refusal.
 */
export function planCopyOrder(order: CopyOrder, position: number, quote: SimQuote): PlannedCopy {
  if (quote.spot) throw new Error(`${quote.name}: spot fills are not copied`);
  const finite = (value: number) => Number.isFinite(value) && value >= 0;
  if (!finite(order.reduceSz) || !finite(order.openSz) || order.reduceSz + order.openSz <= 0) throw new Error(`${quote.name}: nothing to copy`);
  if (!(order.slippageBps >= MIN_SLIPPAGE_BPS && order.slippageBps <= MAX_SLIPPAGE_BPS)) throw new Error(`the slippage cap of a copied order is ${MIN_SLIPPAGE_BPS} to ${MAX_SLIPPAGE_BPS} bps`);
  const { mid, szDecimals } = quote;
  const skipped: string[] = [];
  const held = order.isBuy ? Math.max(-position, 0) : Math.max(position, 0);
  let reduce = Math.min(roundSz(order.reduceSz, szDecimals), held);
  if (order.reduceSz > 0 && held === 0) skipped.push("nothing to reduce: the follower holds no position on that side");
  if (reduce > 0 && reduce * mid < MIN_COPY_ORDER_USD && reduce < held) {
    skipped.push(`a close of ${wire(reduce, szDecimals)} ($${(reduce * mid).toFixed(2)}) is under $10 and not the whole position`);
    reduce = 0;
  }
  let open = roundSz(order.openSz, szDecimals);
  if (open > 0 && order.maxOrderUsd != null && order.maxOrderUsd > 0) {
    const room = Math.max(order.maxOrderUsd - reduce * mid, 0);
    const fits = sizeForUsd(room, mid, szDecimals);
    if (open > fits) {
      skipped.push(`clipped by the largest order of $${order.maxOrderUsd.toFixed(2)}: ${wire(fits, szDecimals)} instead of ${wire(open, szDecimals)}`);
      open = roundSz(Math.min(fits, open), szDecimals);
    }
  }
  if (open > 0 && order.maxPositionUsd != null && order.maxPositionUsd > 0) {
    const afterReduce = order.isBuy ? position + reduce : position - reduce;
    const onSide = order.isBuy ? Math.max(afterReduce, 0) : Math.max(-afterReduce, 0);
    const room = roundSz(Math.max(order.maxPositionUsd - onSide * mid, 0) / mid, szDecimals);
    if (open > room) {
      skipped.push(`clipped by the largest position of $${order.maxPositionUsd.toFixed(2)}: ${wire(room, szDecimals)} instead of ${wire(open, szDecimals)}`);
      open = room;
    }
  }
  if (open > 0 && open * mid < MIN_COPY_ORDER_USD) {
    skipped.push(`an open of ${wire(open, szDecimals)} ($${(open * mid).toFixed(2)}) is under the $10 minimum`);
    open = 0;
  }
  const beyond = order.slippageBps / 10_000;
  const limitPx = Number((order.isBuy ? quote.ask * (1 + beyond) : quote.bid * (1 - beyond)).toFixed(quote.d));
  return { reduce, open, limitPx, skipped };
}

/** The paper account of a desk in the background: cash and the positions its copied orders opened. */
class Book {
  cash: number;
  positions = new Map<string, { szi: number; entry: number }>();

  constructor(balance: number) {
    this.cash = balance;
  }

  szi(coin: string): number {
    return this.positions.get(coin)?.szi ?? 0;
  }

  /** what this desk's fills realized after fees, since the sandbox's day began */
  dayNet = 0;
  dayFills = 0;

  /** books a fill: a same-side fill moves the entry, an opposite one realizes (a flip starts at the fill's price) */
  apply(coin: string, isBuy: boolean, qty: number, px: number, fee: number, szDecimals: number) {
    const pos = this.positions.get(coin) ?? { szi: 0, entry: 0 };
    const signed = isBuy ? qty : -qty;
    let realized = 0;
    if (pos.szi === 0 || Math.sign(pos.szi) === Math.sign(signed)) {
      pos.entry = (pos.entry * Math.abs(pos.szi) + px * qty) / (Math.abs(pos.szi) + qty);
      pos.szi += signed;
    } else {
      realized = (px - pos.entry) * Math.min(qty, Math.abs(pos.szi)) * Math.sign(pos.szi);
      pos.szi += signed;
      if (Math.sign(pos.szi) === Math.sign(signed)) pos.entry = px;
    }
    pos.szi = Number(pos.szi.toFixed(szDecimals));
    this.cash += realized - fee;
    this.dayNet += realized - fee;
    this.dayFills += 1;
    if (pos.szi === 0) this.positions.delete(coin);
    else this.positions.set(coin, pos);
  }
}

interface Background {
  account: SimAccount;
  book: Book;
}

interface Batch {
  coin: string;
  isBuy: boolean;
  spot: boolean;
  sz: number;
  reduce: number;
  open: number;
  /** the size of the position its closing part started from */
  from: number;
  tids: number[];
  lastMs: number;
}

interface Runner {
  config: CopyConfig;
  status: CopyStatus;
  batch: Batch | null;
}

const DAY_MS = 86_400_000;

const object = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const limit = (value: unknown): number | null => (typeof value === "number" ? value : null);

export class SimDesks {
  private background = new Map<string, Background>();
  private config: CopyConfig | null = null;
  private runner: Runner | null = null;
  /** what the desk on screen realized after fees since the day began, and the day it belongs to */
  private shownNet = 0;
  private shownFills = 0;
  private shownDay = -1;
  /** the leader's last burst of fills, for the preview */
  private lastBurst: { coin: string; isBuy: boolean; sz: number; startPosition: number; spot: boolean; timeMs: number; fills: number } | null = null;

  private host: DesksHost;
  /** the saved accounts the sandbox starts with, and the ones saved since (a sub-account added to the Multi-Account Desk) */
  private readonly base: readonly SimAccount[];
  private extra: SimAccount[] = [];
  private maxDesks: number;

  constructor(host: DesksHost, accounts: readonly SimAccount[], maxDesks = MAX_DESKS) {
    this.host = host;
    this.base = accounts;
    this.maxDesks = maxDesks;
  }

  /** the saved accounts of the sandbox that can run a desk in the background */
  get accounts(): readonly SimAccount[] {
    return [...this.base, ...this.extra];
  }

  /** Whether `address` is a saved account of the sandbox (the one on screen included). */
  isSaved(address: string): boolean {
    return this.savedAddresses().some((saved) => same(saved, address));
  }

  /** Whether `address` leads or follows in the settings or in the copy that runs. */
  inGroup(address: string): boolean {
    const held = (config: CopyConfig | null) => config !== null && (same(config.leader, address) || config.followers.some((follower) => same(follower.address, address)));
    return held(this.config) || held(this.runner?.config ?? null);
  }

  /**
   * `POST /api/copy/followers/add`: an account joins the settings as a follower that is switched off (a fixed 1x, no cap); it is saved first
   * when it is not (`account` names it and gives its paper balance), and with no settings yet the desk on screen leads. The refusals are the
   * core's words (crates/kerf/src/api_desks.rs). Answers whether the account was saved by it.
   */
  addFollower(address: unknown, account: { name: string; balance: number } | null): boolean {
    if (this.runner) this.host.refuse("copying runs: stop copying first");
    const added = this.accountOf(address);
    const shown = this.host.shown().address;
    const config: CopyConfig = this.config ?? { leader: shown, followers: [], slippage_bps: DEFAULT_SLIPPAGE_BPS, stagger_ms: null, group: { daily_loss_usd: null, flatten_on_breach: true } };
    if (same(added, config.leader)) this.host.refuse("the leader cannot follow itself");
    if (config.followers.some((follower) => same(follower.address, added))) this.host.refuse(`${shortCopyAddress(added)} follows already: it is in the Multi-Account Desk`);
    if (config.followers.length >= MAX_FOLLOWERS) this.host.refuse(`a leader has 1 to ${MAX_FOLLOWERS} followers: this copy has ${config.followers.length} already`);
    const saved = !this.isSaved(added);
    if (saved) this.extra.push({ name: account?.name || shortCopyAddress(added), address: added, balance: account?.balance ?? 1_000 });
    const follower: CopyFollower = { address: added, sizing: { mode: "fixed", value: 1 }, max_order_usd: null, max_position_usd: null, kill_loss_usd: null, enabled: false };
    const checked = checkCopyConfig({ ...config, followers: [...config.followers, follower] }, this.savedAddresses());
    if ("error" in checked) {
      // nothing is kept of an account saved for a settings that were then refused
      if (saved) this.extra.pop();
      this.host.refuse(checked.error);
    }
    this.config = checked.config;
    return saved;
  }

  // the list

  /** The desk on screen first, then the ones in the background in the order they were started. */
  list(): DesksFeed {
    const shown = this.host.shown();
    const rows: DeskRow[] = [{ ...this.readiness(shown), copy_lead: this.leads(shown.address) }];
    for (const desk of this.background.values()) rows.push(this.rowOf(desk));
    // with more than one desk, each row carries what its account made or lost today
    if (rows.length >= 2) {
      for (const row of rows) if (!("error" in row)) row.day = this.dayOf(row.address);
    }
    return { desks: rows, copy: this.status(), max_desks: this.maxDesks, max_desks_why: DESKS_LIMIT_WHY };
  }

  /** What a real order of the account needs: the sandbox's desks are in PAPER, which needs no agent, and the fee is the Standard tier's. */
  private readiness<T extends Omit<DeskSummary, "copy_lead">>(row: T): T {
    return { ...row, agent: null, agent_approved: null, role: { kind: "master" as const }, fee_tier: "standard", fee_bps: 0.5, flattening: false };
  }

  /** What the account of `address` made or lost since the day began: realized after fees, plus unrealized. */
  private dayOf(address: string): DayFigure {
    const shown = this.host.shown();
    this.rollDay();
    const day_start_ms = Math.floor(this.host.now() / DAY_MS) * DAY_MS;
    if (same(shown.address, address)) {
      const unrealized = shown.upnl;
      return { realized_usd: this.shownNet, unrealized_usd: unrealized, total_usd: this.shownNet + unrealized, fills: this.shownFills, complete: true, day_start_ms };
    }
    const desk = this.background.get(address.toLowerCase());
    const unrealized = desk ? this.rowOf(desk).upnl : 0;
    const realized = desk?.book.dayNet ?? 0;
    return { realized_usd: realized, unrealized_usd: unrealized, total_usd: realized + unrealized, fills: desk?.book.dayFills ?? 0, complete: true, day_start_ms };
  }

  /** The sandbox's UTC day rolled over: the figures start again. */
  private rollDay() {
    const day = Math.floor(this.host.now() / DAY_MS);
    if (day === this.shownDay) return;
    this.shownDay = day;
    this.shownNet = 0;
    this.shownFills = 0;
    for (const desk of this.background.values()) {
      desk.book.dayNet = 0;
      desk.book.dayFills = 0;
    }
  }

  /** `{"t": "desks"}`, the push of the list. */
  message(): Record<string, unknown> {
    return { t: "desks", ...this.list() };
  }

  private leads(address: string): boolean {
    return this.runner !== null && same(this.runner.config.leader, address);
  }

  private rowOf(desk: Background): DeskSummary {
    const positions = [...desk.book.positions].map(([coin, pos]) => {
      const quote = this.host.quote(coin);
      return { coin, szi: wire(pos.szi, quote?.szDecimals ?? 8), upnl: quote ? (quote.mid - pos.entry) * pos.szi : null };
    });
    return {
      ...this.readiness({
        address: desk.account.address,
        name: desk.account.name,
        shown: false,
        account: desk.account.address,
        network: NETWORK,
        exec_mode: "paper" as const,
        active: 0,
        account_value: this.equity(desk),
        upnl: positions.reduce((sum, position) => sum + (position.upnl ?? 0), 0),
        positions,
        ws_connected: true,
      }),
      copy_lead: this.leads(desk.account.address),
    };
  }

  private equity(desk: Background): number {
    let value = desk.book.cash;
    for (const [coin, pos] of desk.book.positions) {
      const quote = this.host.quote(coin);
      if (quote) value += (quote.mid - pos.entry) * pos.szi;
    }
    return value;
  }

  /** The equity of the desk of `address`, on screen or in the background; null when none runs. */
  private equityOf(address: string): number | null {
    const shown = this.host.shown();
    if (same(shown.address, address)) return shown.account_value;
    const desk = this.background.get(address.toLowerCase());
    return desk ? this.equity(desk) : null;
  }

  private runs(address: string): boolean {
    return same(this.host.shown().address, address) || this.background.has(address.toLowerCase());
  }

  private savedAddresses(): string[] {
    return [this.host.shown().address, ...this.accounts.map((account) => account.address)];
  }

  private inCopy(address: string): boolean {
    return this.runner !== null && (same(this.runner.config.leader, address) || this.runner.config.followers.some((follower) => same(follower.address, address)));
  }

  private accountOf(text: unknown): string {
    const checked = addressOf(typeof text === "string" ? text : "");
    return "error" in checked ? this.host.refuse(checked.error) : checked.address;
  }

  // desks

  start(body: Record<string, unknown>): unknown {
    const address = this.accountOf(body.address);
    if (same(this.host.shown().address, address)) this.host.refuse("that account is the one on screen");
    if (this.background.has(address)) this.host.refuse(`a desk of ${shortCopyAddress(address)} runs already`);
    if (this.background.size + 1 >= this.maxDesks) this.host.refuse(`at most ${this.maxDesks} desks run at once (${DESKS_LIMIT_WHY}): stop one in the desks list`);
    const account = this.accounts.find((item) => same(item.address, address)) ?? this.host.refuse(`${address} is not a saved account`);
    this.background.set(address, { account, book: new Book(account.balance) });
    return { address, network: NETWORK, exec_mode: "paper" };
  }

  stop(body: Record<string, unknown>): unknown {
    const address = this.accountOf(body.address);
    if (this.inCopy(address)) this.host.refuse("that desk takes part in the copy: stop the copy first");
    if (!this.background.delete(address)) this.host.refuse("no desk of that account runs in the background");
    return { stopped: address };
  }

  // the copy

  copyAnswer(): unknown {
    return { config: this.config, status: this.status(), note: null };
  }

  /** The settings as the core reads them: what is missing takes its default, what is not a setting is refused. */
  private read(body: Record<string, unknown>): CopyConfig {
    const unreadable = () => this.host.refuse("the copy settings are not in the form the desk reads: a leader, a list of followers with their sizing, and the slippage cap in bps");
    if (typeof body.leader !== "string" || !Array.isArray(body.followers)) return unreadable();
    const followers: CopyFollower[] = body.followers.map((item: unknown) => {
      const raw = object(item);
      const sizing = object(raw?.sizing);
      if (!raw || typeof raw.address !== "string" || !sizing) return unreadable();
      if (sizing.mode === "equity") return { address: raw.address, sizing: { mode: "equity" as const }, max_order_usd: limit(raw.max_order_usd), max_position_usd: limit(raw.max_position_usd), kill_loss_usd: limit(raw.kill_loss_usd), enabled: raw.enabled !== false };
      if (sizing.mode === "fixed" && typeof sizing.value === "number") return { address: raw.address, sizing: { mode: "fixed" as const, value: sizing.value }, max_order_usd: limit(raw.max_order_usd), max_position_usd: limit(raw.max_position_usd), kill_loss_usd: limit(raw.kill_loss_usd), enabled: raw.enabled !== false };
      return unreadable();
    });
    const group = object(body.group);
    const limits: CopyGroupLimits = group ? { daily_loss_usd: typeof group.daily_loss_usd === "number" ? group.daily_loss_usd : null, flatten_on_breach: group.flatten_on_breach !== false } : { daily_loss_usd: null, flatten_on_breach: true };
    // Copy Stagger: a number, or nothing (auto); anything else is not a setting the desk reads
    if (body.stagger_ms !== undefined && body.stagger_ms !== null && typeof body.stagger_ms !== "number") return unreadable();
    return { leader: body.leader, followers, slippage_bps: typeof body.slippage_bps === "number" ? body.slippage_bps : DEFAULT_SLIPPAGE_BPS, stagger_ms: typeof body.stagger_ms === "number" ? body.stagger_ms : null, group: limits };
  }

  copyConfig(body: Record<string, unknown>): unknown {
    const checked = checkCopyConfig(this.read(body), this.savedAddresses());
    if ("error" in checked) this.host.refuse(checked.error);
    this.config = checked.config;
    return checked.config;
  }

  copyStart(): unknown {
    if (this.runner) this.host.refuse("the copy runs already: stop it first to change it");
    if (!this.config) this.host.refuse("no copy settings saved for this network");
    const checked = checkCopyConfig(this.config, this.savedAddresses());
    if ("error" in checked) this.host.refuse(checked.error);
    const config = checked.config;
    const tooMany = copyDesksRefusal(config.followers.filter((follower) => follower.enabled).length, this.maxDesks);
    if (tooMany) this.host.refuse(tooMany);
    if (!this.runs(config.leader)) this.host.refuse(`no desk of the leader ${shortCopyAddress(config.leader)} runs: show it or start it in the background`);
    const followers: CopyFollower[] = [];
    for (const follower of config.followers) {
      if (this.runs(follower.address)) followers.push(follower);
      else if (follower.enabled) this.host.refuse(`no desk of the follower ${shortCopyAddress(follower.address)} runs: start it in the background first`);
    }
    // every account that is to take part must be ready (the sandbox's desks are PAPER: none lacks anything)
    const refusal = armingRefusal(groupLacks(config, this.list(), this.savedAddresses().map((address) => ({ name: shortCopyAddress(address), address }))));
    if (refusal) this.host.refuse(refusal);
    const now = this.host.now();
    const group = groupOf(config);
    const status: CopyStatus = {
      running: true,
      leader: config.leader,
      started_ms: now,
      fills: 0,
      missed: 0,
      followers: followers.map((follower) => ({
        address: follower.address,
        copied: 0,
        skipped: 0,
        failed: 0,
        last: null,
        equity_start: this.equityOf(follower.address),
        equity_now: null,
        stopped: follower.enabled ? null : "switched off in the settings",
        day_pnl_usd: this.dayOf(follower.address).total_usd,
      })),
      group: { limit_usd: group.daily_loss_usd, flatten_on_breach: group.flatten_on_breach, total_usd: null, accounts: [], breach: null },
      ended: null,
      report: null,
      events: [],
    };
    this.runner = { config, status, batch: null };
    this.note("", "copied", `copying ${shortCopyAddress(config.leader)} to ${followers.filter((follower) => follower.enabled).length} follower(s)`);
    return this.status();
  }

  copyStop(): unknown {
    const stopped = this.runner !== null;
    this.runner = null;
    return { stopped };
  }

  // the preview

  /**
   * What each follower would do with the leader's last burst (or an example), and why something is cut or left out: the follower's
   * order is made as for a real one (`planCopyOrder`) and nothing is sent. The reasons are the core's words.
   */
  preview(body: Record<string, unknown>): CopyPreview {
    const config = body.config !== undefined ? this.checkedBody(body.config) : (this.config ?? this.host.refuse("no copy settings yet: choose a leader and a follower first"));
    const leaderRuns = this.runs(config.leader);
    if (!leaderRuns) this.host.refuse(`no desk of the leader ${shortCopyAddress(config.leader)} runs: show it or start it in the background`);
    const example = object(body.example);
    let fill: { coin: string; isBuy: boolean; sz: number; startPosition: number; spot: boolean };
    let source: "last fill" | "example";
    if (example) {
      if (typeof example.coin !== "string" || typeof example.is_buy !== "boolean" || typeof example.sz !== "number") this.host.refuse("the example is a market, a side and a size");
      fill = { coin: example.coin, isBuy: example.is_buy, sz: example.sz, startPosition: typeof example.start_position === "number" ? example.start_position : 0, spot: false };
      source = "example";
    } else {
      if (!this.lastBurst) this.host.refuse("this desk has made no fill yet in this session");
      fill = this.lastBurst;
      source = "last fill";
    }
    const { reduce, open } = splitFill(fill);
    const quote = this.host.quote(fill.coin);
    const leaderEquity = this.equityOf(config.leader);
    const rows: PreviewRow[] = config.followers.map((follower): PreviewRow => {
      const name = this.accounts.find((account) => same(account.address, follower.address))?.name ?? shortCopyAddress(follower.address);
      const base = (verdict: PreviewVerdict, note: string | null): PreviewRow => ({ address: follower.address, name, enabled: follower.enabled, verdict, orders: [], skipped: [], held_back: null, note });
      if (!follower.enabled) return base("off", "switched off in the settings");
      const own = this.equityOf(follower.address);
      const share = ratioOf(follower, leaderEquity, own);
      // what closes needs no share: it is a part of what the copy holds
      if ("error" in share && reduce <= 0) return base("nothing", share.error);
      const ratio = "error" in share ? 0 : share.value;
      const words = "error" in share ? share.error : share.words;
      const desk = this.background.get(follower.address.toLowerCase());
      if (!desk) return this.runs(follower.address) ? base("nothing", "this follower's desk does not take orders in the sandbox: only desks in the background do") : base("no_desk", "no desk of this account runs: start it in the background first");
      if (!quote) return { ...base("error", `unknown market ${fill.coin}`), ratio, ratio_words: words };
      let plan;
      try {
        const held = desk.book.szi(fill.coin);
        plan = planCopyOrder({ coin: fill.coin, isBuy: fill.isBuy, reduceSz: Math.abs(held) * partOf(reduce, Math.abs(fill.startPosition)), openSz: open * ratio, slippageBps: config.slippage_bps, maxOrderUsd: follower.max_order_usd ?? null, maxPositionUsd: follower.max_position_usd ?? null, source: "preview" }, held, quote);
      } catch (error) {
        return { ...base("error", (error as Error).message), ratio, ratio_words: words };
      }
      const orders = ([[plan.reduce, true], [plan.open, false]] as const).filter(([size]) => size > 0).map(([size, reduceOnly]) => ({ size: wire(size, quote.szDecimals), reduce_only: reduceOnly, notional_usd: size * quote.mid }));
      const verdict: PreviewVerdict = orders.length === 0 ? "nothing" : plan.skipped.length > 0 ? "cut" : "sends";
      return { address: follower.address, name, enabled: true, verdict, ratio, ratio_words: words, orders, skipped: plan.skipped, held_back: null, fee_bps: 0, fee_tier: "standard", mid: quote.mid, exec_mode: "paper", note: null };
    });
    return { source, leader: config.leader, leader_equity: leaderEquity, fill: { coin: fill.coin, is_buy: fill.isBuy, sz: fill.sz, reduce, open, px: quote?.mid ?? 0, spot: fill.spot, start_position: fill.startPosition }, rows };
  }

  private checkedBody(body: unknown): CopyConfig {
    const raw = object(body);
    if (!raw) return this.host.refuse("the copy settings are not in the form the desk reads: a leader, a list of followers with their sizing, and the slippage cap in bps");
    const checked = checkCopyConfig(this.read(raw), this.savedAddresses());
    return "error" in checked ? this.host.refuse(checked.error) : checked.config;
  }

  // the emergency button

  /**
   * FLATTEN ALL ACCOUNTS: copying stops, then every desk of the group cancels and closes its positions. The group is the leader and the
   * followers of the copy (the running one's, else the saved ones; the ones switched off too), among the desks that run; without
   * settings, every desk that runs. The report says what each account did.
   */
  flattenAll(): GroupReport {
    const config = this.runner?.config ?? this.config;
    const wanted = config ? [config.leader, ...config.followers.map((follower) => follower.address)] : [this.host.shown().address, ...this.background.keys()];
    const addresses = wanted.map((address) => address.toLowerCase()).filter((address, at, all) => this.runs(address) && all.indexOf(address) === at);
    if (addresses.length === 0) this.host.refuse("no desk of the group runs: there is nothing to flatten");
    const runner = this.runner;
    if (runner && runner.status.running) {
      runner.status.running = false;
      runner.status.ended = "copying stopped: FLATTEN ALL ACCOUNTS was pressed";
      this.note("", "stopped", runner.status.ended);
    }
    const report = this.cancelOrFlatten(true, "FLATTEN ALL ACCOUNTS", addresses);
    if (runner) {
      runner.status.report = report;
      this.note("", "stopped", this.reportLine(report));
    }
    return report;
  }

  private reportLine(report: GroupReport): string {
    const ok = report.accounts.filter((account) => account.ok).length;
    const settled = report.accounts.filter((account) => account.settled).length;
    return `${report.reason}: ${report.flattened ? "cancelled and flattened" : "cancelled"} on ${ok} of ${report.accounts.length} account(s)${report.flattened ? `, ${settled} seen flat` : ""}`;
  }

  /** Every desk of `addresses` cancels and, if asked, closes its positions at the touch; one outcome per account. */
  private cancelOrFlatten(flatten: boolean, reason: string, addresses: string[]): GroupReport {
    const accounts: GroupOutcome[] = addresses
      .filter((address) => this.runs(address))
      .map((address) => {
        const shown = this.host.shown();
        const isShown = same(shown.address, address);
        const desk = this.background.get(address.toLowerCase());
        const name = isShown ? shown.name : (desk?.account.name ?? shortCopyAddress(address));
        const before = isShown ? shown.positions.length : (desk?.book.positions.size ?? 0);
        if (flatten) {
          if (isShown) this.host.flatten?.();
          else if (desk) this.closeAll(desk);
        } else if (isShown) this.host.cancel?.();
        const text = flatten ? `flat: 0 engine(s) stopped, 0 order(s) cancelled, ${before} position(s) closed` : "0 engine(s) stopped, 0 other order(s) cancelled";
        return { address, name, ok: true, settled: true, text, engines_stopped: 0, orders_cancelled: 0, positions_before: before, positions_left: flatten ? 0 : null };
      });
    return { t_ms: this.host.now(), reason, flattened: flatten, accounts };
  }

  /** A background desk closes every position at the touch, reduce-only. */
  private closeAll(desk: Background) {
    for (const [coin, pos] of [...desk.book.positions]) {
      const quote = this.host.quote(coin);
      if (!quote) continue;
      const isBuy = pos.szi < 0;
      const px = isBuy ? quote.ask : quote.bid;
      desk.book.apply(coin, isBuy, Math.abs(pos.szi), px, (Math.abs(pos.szi) * px * quote.takerBps) / 10_000, quote.szDecimals);
    }
  }

  /** The copy's status as the page reads it; null while no copy runs. */
  private status(): CopyStatus | null {
    const runner = this.runner;
    if (!runner) return null;
    const { status } = runner;
    // the sandbox's followers mirror the leader's fills at once: they never point the other way (the real core lists such a follower here)
    return { ...status, followers: status.followers.map((follower) => ({ ...follower })), events: status.events.map((event) => ({ ...event })), desync: [] };
  }

  private note(follower: string, kind: CopyEventKind, text: string) {
    const status = this.runner?.status;
    if (!status) return;
    const event: CopyEvent = { t_ms: this.host.now(), follower, kind, text };
    status.events.unshift(event);
    if (status.events.length > COPY_EVENTS) status.events.length = COPY_EVENTS;
  }

  // the fills

  /** A fill of the desk on screen, offered to the copy (only while one follows this desk). */
  onFill(fill: LeaderFill) {
    this.rollDay();
    this.shownNet += fill.net ?? 0;
    this.shownFills += 1;
    // the preview's "last fill": the fills of one burst on one market and side, summed
    const burst = this.lastBurst;
    if (burst && burst.coin === fill.coin && burst.isBuy === fill.isBuy && fill.timeMs - burst.timeMs <= COPY_BATCH_MS) {
      burst.sz += fill.sz;
      burst.timeMs = fill.timeMs;
      burst.fills += 1;
    } else {
      this.lastBurst = { coin: fill.coin, isBuy: fill.isBuy, sz: fill.sz, startPosition: fill.startPosition, spot: fill.spot, timeMs: fill.timeMs, fills: 1 };
    }
    const runner = this.runner;
    if (!runner || !runner.status.running || !this.leads(this.host.shown().address)) return;
    const { reduce, open } = splitFill(fill);
    const current = runner.batch;
    if (current && current.coin === fill.coin && current.isBuy === fill.isBuy && fill.timeMs - current.lastMs <= COPY_BATCH_MS) {
      current.sz += fill.sz;
      current.reduce += reduce;
      if (reduce > 0) current.from = Math.max(current.from, Math.abs(fill.startPosition));
      current.open += open;
      current.tids.push(fill.tid);
      current.lastMs = fill.timeMs;
      return;
    }
    this.flush();
    runner.batch = { coin: fill.coin, isBuy: fill.isBuy, spot: fill.spot, sz: fill.sz, reduce, open, from: reduce > 0 ? Math.abs(fill.startPosition) : 0, tids: [fill.tid], lastMs: fill.timeMs };
  }

  /** Called every tick: a burst of fills that ended is copied as one order. */
  step() {
    const batch = this.runner?.batch;
    if (batch && this.host.now() - batch.lastMs >= COPY_BATCH_MS) this.flush();
    this.watch();
  }

  /** The group's day: published to the status, and the limit watched with no fill at all (an open position can lose too). */
  private watch() {
    const runner = this.runner;
    if (!runner || !runner.status.running) return;
    const armed = [runner.config.leader, ...runner.config.followers.filter((f) => f.enabled).map((f) => f.address)].filter((address) => this.runs(address));
    const days = armed.map((address) => ({ address, figure: this.dayOf(address), error: null }));
    const total = days.reduce((sum, day) => sum + day.figure.total_usd, 0);
    const { status } = runner;
    status.group = { ...(status.group ?? { limit_usd: null, flatten_on_breach: true, breach: null }), total_usd: total, accounts: days };
    for (const day of days) {
      const entry = status.followers.find((follower) => same(follower.address, day.address));
      if (entry) entry.day_pnl_usd = day.figure.total_usd;
    }
    const limit = status.group.limit_usd;
    if (limit !== null && limit > 0 && total <= -limit) {
      const parts = days.map((day) => `${shortCopyAddress(day.address)} ${day.figure.total_usd < 0 ? "-" : "+"}$${Math.abs(day.figure.total_usd).toFixed(2)}`).join(", ");
      this.trip(`the group lost $${(-total).toFixed(2)} since the UTC day began (limit $${limit.toFixed(2)}): ${parts}`, -total, limit);
    }
  }

  /** The limit was reached: copying stops, every account cancels and, by the setting, flattens, and the report says what each did. */
  private trip(reason: string, loss: number, limit: number) {
    const runner = this.runner;
    if (!runner || !runner.status.running) return;
    const { status } = runner;
    status.running = false;
    status.ended = reason;
    status.group = { ...(status.group ?? { limit_usd: limit, flatten_on_breach: true, total_usd: -loss, accounts: [] }), breach: { t_ms: this.host.now(), reason, loss_usd: loss, limit_usd: limit } };
    this.note("", "stopped", `group limit: ${reason}`);
    const flatten = status.group.flatten_on_breach;
    const report = this.cancelOrFlatten(flatten, `group daily loss limit: ${reason}`, [runner.config.leader, ...runner.config.followers.filter((f) => f.enabled).map((f) => f.address)]);
    status.report = report;
    this.note("", "stopped", this.reportLine(report));
  }

  private flush() {
    const runner = this.runner;
    const batch = runner?.batch;
    if (!runner || !batch) return;
    runner.batch = null;
    runner.status.fills += batch.tids.length;
    if (batch.spot) {
      this.note("", "skipped", `${batch.coin}: spot fills are not copied`);
      return;
    }
    // the group's limit, checked before every copy
    this.watch();
    if (!runner.status.running) return;
    const leaderEquity = this.equityOf(runner.config.leader);
    for (const follower of runner.config.followers) {
      if (follower.enabled) this.follow(runner, follower, batch, leaderEquity);
    }
  }

  /** One follower's share of a batch: the loss limit first, then the order, then what its desk makes of it. */
  private follow(runner: Runner, follower: CopyFollower, batch: Batch, leaderEquity: number | null) {
    const { status, config } = runner;
    const entry = status.followers.find((item) => item.address === follower.address);
    if (!entry) return;
    const own = this.equityOf(follower.address);
    entry.equity_now = own;
    if (entry.equity_start === null) entry.equity_start = own;
    const maxLoss = follower.kill_loss_usd ?? null;
    if (!entry.stopped && maxLoss !== null && entry.equity_start !== null && own !== null && entry.equity_start - own > maxLoss) {
      entry.stopped = `equity fell $${(entry.equity_start - own).toFixed(2)} since copying started (limit $${maxLoss.toFixed(2)})`;
      this.note(follower.address, "stopped", entry.stopped);
    }
    // past its limit the follower opens nothing more, and still closes with the leader
    const out = Boolean(entry.stopped);
    if (out && batch.reduce <= 0) return;
    const skip = (why: string) => {
      entry.skipped += 1;
      entry.last = why;
      this.note(follower.address, "skipped", why);
    };
    const share = ratioOf(follower, leaderEquity, own);
    // what closes needs no share: it is a part of what the copy holds
    if ("error" in share && batch.reduce <= 0) return skip(share.error);
    const ratio = "error" in share ? 0 : share.value;
    const desk = this.background.get(follower.address);
    if (!desk) return skip("this follower's desk does not take orders in the sandbox: only desks in the background do");
    const quote = this.host.quote(batch.coin);
    const side = batch.isBuy ? "BUY" : "SELL";
    const source = `copy of ${shortCopyAddress(config.leader)} ${side} ${Math.round(batch.sz * 1e8) / 1e8} ${batch.coin} x ${ratio.toFixed(4)} (fill ${batch.tids.join(", ")})`;
    const fail = (why: string) => {
      entry.failed += 1;
      entry.last = why;
      this.note(follower.address, "failed", why);
    };
    if (!quote) return fail(`unknown market ${batch.coin}`);
    let plan: PlannedCopy;
    try {
      plan = planCopyOrder({ coin: batch.coin, isBuy: batch.isBuy, reduceSz: Math.abs(desk.book.szi(batch.coin)) * partOf(batch.reduce, batch.from), openSz: out ? 0 : batch.open * ratio, slippageBps: config.slippage_bps, maxOrderUsd: follower.max_order_usd ?? null, maxPositionUsd: follower.max_position_usd ?? null, source }, desk.book.szi(batch.coin), quote);
    } catch (error) {
      return fail((error as Error).message);
    }
    const sent: { limit_px: string; reduce_only: boolean; size: string }[] = [];
    for (const [size, reduceOnly] of [[plan.reduce, true], [plan.open, false]] as const) {
      if (size <= 0) continue;
      // an IOC within the cap fills at the touch at once
      const px = batch.isBuy ? quote.ask : quote.bid;
      desk.book.apply(batch.coin, batch.isBuy, size, px, (size * px * quote.takerBps) / 10_000, quote.szDecimals);
      sent.push({ limit_px: wire(plan.limitPx, quote.d), reduce_only: reduceOnly, size: wire(size, quote.szDecimals) });
    }
    if (sent.length > 0) {
      entry.copied += 1;
      entry.last = plan.skipped.length > 0 ? `sent ${JSON.stringify(sent)} (cut: ${plan.skipped.join("; ")})` : `sent ${JSON.stringify(sent)}`;
      this.note(follower.address, "copied", entry.last);
    } else {
      skip(`nothing sent: ${JSON.stringify(plan.skipped.length > 0 ? plan.skipped : ["nothing left to send"])}`);
    }
  }
}
