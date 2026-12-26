// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Bar Replay of one chart: what is loaded, where the cursor is, whether it plays, what the Replay
// Paper form holds and what the account has done. One session per chart of the dock, kept here
// (not in the component) so that a switch of layout or tab does not lose it. The arithmetic is in
// src/replay.ts and src/replayPaper.ts; this file is the state, the timer and the requests.
//
// Nothing in here is sent to the exchange. The only request is the read of the market's history,
// `POST /api/script/bars`; every order, stop and take-profit is the Replay Paper account's own.

import { useSyncExternalStore } from "react";
import { isReplayMove, type ChartLevel, type LevelMove } from "./chart";
import type { Picked } from "./chartView";
import { pickedDataset, sourceBlocked, sourcePart, type DataSource } from "./dataImport";
import { datasetsCell } from "./dataImportStore";
import { fmtTickPx, pxAlone } from "./format";
import { createPref } from "./prefs";
import {
  atEnd,
  defaultStart,
  exitsFromText,
  fmtUtcStamp,
  indexAtTime,
  paperMarketOf,
  parseReplay,
  parseUtcStamp,
  placeContext,
  REPLAY_BARS,
  REPLAY_SPEEDS,
  rewindRun,
  shownBars,
  sizeFromText,
  startProblem,
  startRun,
  stepDelayMs,
  stepRun,
  type ReplayAnswer,
  type ReplayData,
  type ReplayRun,
  type RungText,
} from "./replay";
import {
  addRung,
  cancelAll,
  cancelOrder,
  clearExits,
  equityOf,
  fillName,
  moveOrder,
  moveRung,
  newAccount,
  PAPER_BALANCE,
  placeOrder,
  paperLevels,
  placeRisk,
  riskLevels,
  riskLines,
  riskPlan,
  setExits,
  setStop,
  type Changed,
  type PaperAccount,
  type PaperFill,
  type PaperMarket,
  type PaperSide,
  type Placed,
  type PlaceContext,
  type RiskInput,
} from "./replayPaper";
import { getSnapshot, post } from "./store";
import { toast } from "./toast";
import type { Candle, CandleInterval } from "./types";

/** The price fields of the form a click on the chart can fill. */
export type PriceField = "limit" | "stop" | "rung0" | "rung1" | "rung2" | "rung3" | "rrEntry" | "rrStop" | "rrTarget";

/** What the next click on the chart is for: the bar to start from, or the price for a field. */
export type ReplayPick = { kind: "bar" } | { kind: "price"; field: PriceField };

/** The order form as typed. */
export interface Ticket {
  unit: "usd" | "coin";
  size: string;
  limit: string;
  stop: string;
  rungs: RungText[];
  /** the stop and rungs typed go with the next order */
  attach: boolean;
  reduceOnly: boolean;
}

/** The R:R tool: three lines on the chart and what to risk. */
export interface RiskTool {
  on: boolean;
  entry: number;
  stop: number;
  target: number;
  mode: "usd" | "pct";
  amount: string;
  entryKind: "limit" | "market";
}

/** What the account last said: a fill, or the reason an order was refused. */
export interface PaperNote {
  text: string;
  error: boolean;
}

export interface ReplaySession {
  /** which chart of the dock */
  slot: number;
  coin: string;
  name: string;
  interval: CandleInterval;
  szDecimals: number;
  pxMaxDecimals: number;
  /** where the bars come from: the chart's market, or an imported file (`dataset`) */
  source: DataSource;
  /** the imported file the bars come from while `source` is the file */
  dataset: string | null;
  /** how many bars were asked for */
  count: number;
  status: "loading" | "ready" | "error";
  error: string;
  data: ReplayData | null;
  run: ReplayRun | null;
  /** the candles the chart shows: up to the cursor (all of them while a start is picked) */
  shown: Candle[];
  playing: boolean;
  speed: number;
  pick: ReplayPick | null;
  /** the start as typed, UTC */
  startText: string;
  startError: string;
  balanceText: string;
  ticket: Ticket;
  risk: RiskTool;
  note: PaperNote | null;
  /** counts every time the chart has to start over at the right edge (a new start, a new load) */
  epoch: number;
}

const accept = (list: readonly number[]) => (value: string): value is string => list.some((n) => String(n) === value);
const barsPref = createPref<string>("kerf.replay.bars", "500", accept(REPLAY_BARS));
const speedPref = createPref<string>("kerf.replay.speed", "5", accept(REPLAY_SPEEDS));
const balancePref = createPref<string>("kerf.replay.balance", String(PAPER_BALANCE), (value): value is string => typeof value === "string");
const unitPref = createPref<string>("kerf.replay.unit", "usd", (value): value is string => value === "usd" || value === "coin");

const BLANK_RUNGS: RungText[] = [
  { px: "", share: "" },
  { px: "", share: "" },
  { px: "", share: "" },
  { px: "", share: "" },
];

function freshTicket(): Ticket {
  return { unit: unitPref.get() === "coin" ? "coin" : "usd", size: "", limit: "", stop: "", rungs: BLANK_RUNGS.map((row) => ({ ...row })), attach: true, reduceOnly: false };
}

const NO_RISK: RiskTool = { on: false, entry: 0, stop: 0, target: 0, mode: "usd", amount: "100", entryKind: "limit" };

// ---------------------------------------------------------------------------------------------
// the store

let sessions: ReadonlyMap<number, ReplaySession> = new Map();
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setInterval>>();
const loads = new Map<number, number>();
let loadSeq = 0;

function put(slot: number, session: ReplaySession | null) {
  const next = new Map(sessions);
  if (session) next.set(slot, session);
  else next.delete(slot);
  sessions = next;
  listeners.forEach((listener) => listener());
}

function update(slot: number, change: (session: ReplaySession) => ReplaySession) {
  const session = sessions.get(slot);
  if (!session) return;
  const next = change(session);
  if (next !== session) put(slot, next);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The replay of a chart, or null while it shows the live market. */
export function useReplay(slot: number | undefined): ReplaySession | null {
  return useSyncExternalStore(subscribe, () => (slot == null ? null : (sessions.get(slot) ?? null)));
}

/** The replay of a chart now (for what runs outside React). */
export function replayOf(slot: number): ReplaySession | null {
  return sessions.get(slot) ?? null;
}

// ---------------------------------------------------------------------------------------------
// entering, leaving, loading

export function enterReplay(slot: number, coin: string, interval: CandleInterval) {
  if (sessions.has(slot)) return;
  const market = getSnapshot().marketByCoin.get(coin);
  put(slot, {
    slot,
    coin,
    name: market?.name || coin,
    interval,
    szDecimals: market?.sz_decimals ?? 2,
    pxMaxDecimals: market?.px_max_decimals ?? 6,
    source: "market",
    dataset: null,
    count: Number(barsPref.get()),
    status: "loading",
    error: "",
    data: null,
    run: null,
    shown: [],
    playing: false,
    speed: Number(speedPref.get()),
    pick: null,
    startText: "",
    startError: "",
    balanceText: balancePref.get(),
    ticket: freshTicket(),
    risk: { ...NO_RISK },
    note: null,
    epoch: 0,
  });
  void load(slot);
}

export function exitReplay(slot: number) {
  halt(slot);
  loads.delete(slot);
  put(slot, null);
}

/** Leaves the replay of a chart because what it shows has changed (another market or timeframe). */
export function endReplayOf(slot: number, why: string) {
  if (!sessions.has(slot)) return;
  exitReplay(slot);
  toast(`Replay ended: ${why}`, "info");
}

async function load(slot: number) {
  const session = sessions.get(slot);
  if (!session) return;
  const id = (loadSeq += 1);
  loads.set(slot, id);
  halt(slot);
  update(slot, (s) => ({ ...s, status: "loading", error: "", playing: false, pick: null }));
  try {
    // an imported file stands in for the market: the request still names the chart's market (its shape is the same), the desk ignores it
    const blocked = sourceBlocked(session.source, datasetsCell.get().items, session.dataset);
    if (blocked) {
      update(slot, (s) => ({ ...s, status: "error", error: blocked }));
      return;
    }
    const answer = await post<ReplayAnswer>("/api/script/bars", { coin: session.coin, interval: session.interval, bars: session.count, ...sourcePart(session.source, session.dataset) });
    if (loads.get(slot) !== id || !sessions.has(slot)) return;
    const data = parseReplay(answer, session.interval);
    if (typeof data === "string") {
      update(slot, (s) => ({ ...s, status: "error", error: data }));
      return;
    }
    // the bars of a file carry their own name and price grid
    if (session.source === "file") update(slot, (s) => ({ ...s, name: data.name, szDecimals: FILE_SIZE_DECIMALS, pxMaxDecimals: priceDecimals(data.bars.map((bar) => bar.c)) }));
    update(slot, (s) => {
      // a reload keeps the time the cursor was at when the new bars cover it
      const was = s.run && s.data ? s.data.bars[s.run.cursor]?.t : undefined;
      const kept = was != null ? indexAtTime(data.bars, was, data.barMs) : null;
      const start = Math.min(kept ?? defaultStart(data.bars.length), data.bars.length - 2);
      return begin({ ...s, status: "ready", error: "", data }, start);
    });
  } catch (error) {
    if (loads.get(slot) !== id || !sessions.has(slot)) return;
    update(slot, (s) => ({ ...s, status: "error", error: error instanceof Error ? error.message : String(error) }));
  }
}

/** Asks for the bars again (after a refusal, or for another number of them). */
export function reloadReplay(slot: number) {
  void load(slot);
}

/** The lot of a file's market is unknown: sizes go to four decimals. */
const FILE_SIZE_DECIMALS = 4;

/** The decimals the prices of a file are written with, at most eight. */
function priceDecimals(prices: readonly number[]): number {
  let most = 0;
  for (const price of prices.slice(0, 500)) {
    const text = String(price);
    if (text.includes("e")) return 8;
    const at = text.indexOf(".");
    if (at >= 0) most = Math.max(most, text.length - at - 1);
  }
  return Math.min(8, most);
}

/** Switches the bars of a replay between the chart's market and an imported file; the bars are read again. */
export function setReplaySource(slot: number, source: DataSource, dataset: string | null) {
  const session = sessions.get(slot);
  if (!session) return;
  const picked = source === "file" ? pickedDataset(datasetsCell.get().items, dataset) : null;
  const market = getSnapshot().marketByCoin.get(session.coin);
  update(slot, (s) => ({
    ...s,
    source,
    dataset: picked,
    name: market?.name || session.coin,
    szDecimals: market?.sz_decimals ?? 2,
    pxMaxDecimals: market?.px_max_decimals ?? 6,
  }));
  void load(slot);
}

export function setBarCount(slot: number, count: number) {
  barsPref.set(String(count));
  update(slot, (s) => ({ ...s, count }));
  void load(slot);
}

// ---------------------------------------------------------------------------------------------
// the cursor

function balanceOfText(text: string): number {
  const value = Number(text);
  return Number.isFinite(value) && value >= 10 ? value : PAPER_BALANCE;
}

/** The session with its run started at `index`: the account starts over, nothing plays, the lines of the R:R tool go. */
function begin(session: ReplaySession, index: number): ReplaySession {
  const data = session.data;
  if (!data) return session;
  const at = Math.max(0, Math.min(index, data.bars.length - 2));
  const run = startRun(at, balanceOfText(session.balanceText));
  return {
    ...session,
    run,
    shown: shownBars(data, run, false),
    playing: false,
    pick: null,
    startText: fmtUtcStamp(data.bars[at].t),
    startError: "",
    risk: { ...session.risk, on: false },
    note: null,
    epoch: session.epoch + 1,
  };
}

/** What a session shows once its run or its pick changed. */
function shownOf(session: ReplaySession, run: ReplayRun): ReplaySession {
  return session.data ? { ...session, run, shown: shownBars(session.data, run, session.pick?.kind === "bar") } : session;
}

function halt(slot: number) {
  const timer = timers.get(slot);
  if (timer !== undefined) clearInterval(timer);
  timers.delete(slot);
}

function runTimer(slot: number) {
  halt(slot);
  const session = sessions.get(slot);
  if (!session?.playing) return;
  timers.set(
    slot,
    setInterval(() => stepOne(slot, true), stepDelayMs(session.speed)),
  );
}

function fillText(fill: PaperFill, session: ReplaySession): string {
  const pnl = fill.pnl == null ? "" : ` · PnL ${fill.pnl >= 0 ? "+" : "-"}$${Math.abs(fill.pnl).toFixed(2)}`;
  return `${fillName(fill)} ${fill.side.toUpperCase()} ${fill.size} ${session.name} at ${pxAlone(fmtTickPx(fill.px, session.szDecimals, session.pxMaxDecimals))}${pnl}`;
}

/** One bar on. While playing, the end of the history stops the play. */
export function stepOne(slot: number, playing = false) {
  const session = sessions.get(slot);
  if (!session?.data || !session.run) return;
  if (atEnd(session.data, session.run)) {
    pauseReplay(slot);
    return;
  }
  const data = session.data;
  const before = session.run.account.fills.length;
  const run = stepRun(data, paperMarketOf(data, session.szDecimals, session.pxMaxDecimals), session.run);
  const filled = run.account.fills.length > before ? run.account.fills[run.account.fills.length - 1] : null;
  const ended = atEnd(data, run);
  update(slot, (s) => {
    const next = shownOf({ ...s, playing: playing && !ended ? s.playing : false }, run);
    return filled ? { ...next, note: { text: fillText(filled, s), error: false } } : next;
  });
  if (!playing || ended) halt(slot);
}

export function playReplay(slot: number) {
  const session = sessions.get(slot);
  if (!session?.data || !session.run || atEnd(session.data, session.run) || session.pick) return;
  update(slot, (s) => ({ ...s, playing: true }));
  runTimer(slot);
}

export function pauseReplay(slot: number) {
  halt(slot);
  update(slot, (s) => (s.playing ? { ...s, playing: false } : s));
}

export function togglePlay(slot: number) {
  if (sessions.get(slot)?.playing) pauseReplay(slot);
  else playReplay(slot);
}

export function setSpeed(slot: number, speed: number) {
  speedPref.set(String(speed));
  update(slot, (s) => ({ ...s, speed }));
  runTimer(slot);
}

/** Back to where the replay started: the account starts over with its balance. */
export function backToStart(slot: number) {
  halt(slot);
  update(slot, (s) => (s.data && s.run ? { ...shownOf({ ...s, playing: false, risk: { ...s.risk, on: false }, note: null }, rewindRun(s.run, balanceOfText(s.balanceText))), epoch: s.epoch + 1 } : s));
}

/** Starts the replay at a bar (an index into the loaded bars). */
export function startAt(slot: number, index: number) {
  halt(slot);
  update(slot, (s) => begin(s, index));
}

/** Starts at the bar a typed UTC time falls in. */
export function startAtTime(slot: number) {
  const session = sessions.get(slot);
  if (!session?.data) return;
  const problem = startProblem(session.data, session.startText);
  const t = parseUtcStamp(session.startText);
  const index = problem || t == null ? null : indexAtTime(session.data.bars, t, session.data.barMs);
  if (index == null) {
    update(slot, (s) => ({ ...s, startError: problem ?? "that time is outside the bars loaded" }));
    return;
  }
  if (index > session.data.bars.length - 2) {
    update(slot, (s) => ({ ...s, startError: "that is the last bar: pick an earlier one, there must be a bar to play after it" }));
    return;
  }
  startAt(slot, index);
}

export function setStartText(slot: number, text: string) {
  update(slot, (s) => ({ ...s, startText: text, startError: "" }));
}

/** Arms the choice of a bar or a price on the chart (the same again, or null, lets it go). */
export function armPick(slot: number, pick: ReplayPick | null) {
  const session = sessions.get(slot);
  if (!session?.data || !session.run) return;
  const same = pick && session.pick && pick.kind === session.pick.kind && (pick.kind === "bar" || (session.pick.kind === "price" && session.pick.field === pick.field));
  const next = same ? null : pick;
  halt(slot);
  update(slot, (s) => (s.data && s.run ? { ...shownOf({ ...s, pick: next, playing: false }, s.run), epoch: next?.kind === "bar" || s.pick?.kind === "bar" ? s.epoch + 1 : s.epoch } : s));
}

// ---------------------------------------------------------------------------------------------
// the form

export function setTicket(slot: number, patch: Partial<Ticket>) {
  if (patch.unit) unitPref.set(patch.unit);
  update(slot, (s) => ({ ...s, ticket: { ...s.ticket, ...patch } }));
}

export function setRungText(slot: number, index: number, patch: Partial<RungText>) {
  update(slot, (s) => ({ ...s, ticket: { ...s.ticket, rungs: s.ticket.rungs.map((row, i) => (i === index ? { ...row, ...patch } : row)) } }));
}

export function setRisk(slot: number, patch: Partial<RiskTool>) {
  update(slot, (s) => ({ ...s, risk: { ...s.risk, ...patch } }));
}

/** The balance the account starts with: changes only while it is flat (nothing open, nothing resting). */
export function setBalanceText(slot: number, text: string) {
  update(slot, (s) => {
    const value = Number(text);
    const flat = !s.run?.account.position && (s.run?.account.orders.length ?? 0) === 0;
    if (!s.run || !flat || !Number.isFinite(value) || value < 10) return { ...s, balanceText: text };
    balancePref.set(String(value));
    return { ...s, balanceText: text, run: { ...s.run, account: { ...s.run.account, start: value } } };
  });
}

function noted(session: ReplaySession, text: string, error: boolean): ReplaySession {
  return { ...session, note: { text, error } };
}

/** What a paper action works with: the loaded bars, the account, its market and the moment orders are placed at. */
interface Env {
  data: ReplayData;
  run: ReplayRun;
  market: PaperMarket;
  ctx: PlaceContext;
}

function envOf(session: ReplaySession): Env | null {
  if (!session.data || !session.run) return null;
  return { data: session.data, run: session.run, market: paperMarketOf(session.data, session.szDecimals, session.pxMaxDecimals), ctx: placeContext(session.data, session.run) };
}

type Outcome = { account: PaperAccount; text: string } | { error: string };

/**
 * Runs a paper action: the account it answers with is the new one, the words go to the note. An
 * action that places an order (`placing`) needs a bar after the cursor to fill on.
 */
function act(slot: number, doIt: (session: ReplaySession, env: Env) => Outcome, placing = false) {
  const session = sessions.get(slot);
  if (!session) return;
  const env = envOf(session);
  if (!env) return;
  const result: Outcome = placing && atEnd(env.data, env.run) ? { error: "the replay is at the last bar: there is no bar after it to fill on" } : doIt(session, env);
  update(slot, (s) => {
    if ("error" in result) return noted(s, result.error, true);
    return noted(s.run ? { ...s, run: { ...s.run, account: result.account } } : s, result.text, false);
  });
}

const money = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function fromPlaced(placed: Placed | Changed, text: string): Outcome {
  return placed.ok ? { account: placed.account, text } : { error: placed.error };
}

/** Market or limit order from the form (size, price, and the exits when they are to go with it). */
export function placeFromTicket(slot: number, kind: "market" | "limit", side: PaperSide) {
  act(slot, (s, env) => {
    const ticket = s.ticket;
    const px = kind === "limit" ? Number(ticket.limit) : env.ctx.last;
    if (kind === "limit" && !(px > 0)) return { error: "enter the price of the limit order" };
    const size = sizeFromText(ticket.unit, ticket.size, px, s.szDecimals);
    if (typeof size === "string") return { error: size };
    const exits = ticket.attach ? exitsFromText(ticket.stop, ticket.rungs) : null;
    if (typeof exits === "string") return { error: exits };
    const placed = placeOrder(env.run.account, env.market, { kind, side, size, px: kind === "limit" ? px : undefined, reduceOnly: ticket.reduceOnly, exits }, env.ctx);
    const where = kind === "limit" ? ` at ${pxAlone(fmtTickPx(px, s.szDecimals, s.pxMaxDecimals))}: it fills when a bar trades through it` : ": it fills at the open of the next bar";
    return fromPlaced(placed, `${kind === "limit" ? "Limit" : "Market"} ${side.toUpperCase()} ${size} ${s.name}${where}`);
  }, true);
}

/** Sets the stop and the ladder typed in the form on the open position. */
export function applyTicketExits(slot: number) {
  act(slot, (s, env) => {
    const exits = exitsFromText(s.ticket.stop, s.ticket.rungs);
    if (typeof exits === "string") return { error: exits };
    if (exits.stop == null && exits.rungs.length === 0) return { error: "type a stop or a take-profit first" };
    // only what was typed is replaced: a stop alone leaves the ladder, a ladder alone leaves the stop
    const account = env.run.account;
    const draft = { stop: exits.stop ?? account.exits.stop, rungs: exits.rungs.length > 0 ? exits.rungs : account.exits.rungs.filter((rung) => !rung.done).map((rung) => ({ px: rung.px, share: rung.share })) };
    return fromPlaced(setExits(account, env.market, draft, env.ctx), "Exits set on the position");
  });
}

export function clearPositionExits(slot: number) {
  act(slot, (_, env) => ({ account: clearExits(env.run.account), text: "The stop and the take-profits are off the position" }));
}

export function cancelPaperOrder(slot: number, id: number) {
  act(slot, (_, env) => ({ account: cancelOrder(env.run.account, id), text: "Order canceled" }));
}

export function cancelPaperOrders(slot: number) {
  act(slot, (_, env) => ({ account: cancelAll(env.run.account), text: "Every resting order canceled" }));
}

/** Closes the whole position at the open of the next bar. */
export function closePosition(slot: number) {
  act(slot, (s, env) => {
    const position = env.run.account.position;
    if (!position) return { error: "there is no position to close" };
    const placed = placeOrder(env.run.account, env.market, { kind: "market", side: position.long ? "sell" : "buy", size: position.size, reduceOnly: true }, env.ctx);
    return fromPlaced(placed, `Closing ${position.size} ${s.name}: it fills at the open of the next bar`);
  }, true);
}

/** The account starts over with its balance; the cursor stays where it is. */
export function resetPaper(slot: number) {
  update(slot, (s) => {
    if (!s.run) return s;
    return noted({ ...s, run: { ...s.run, account: newAccount(balanceOfText(s.balanceText)) }, risk: { ...s.risk, on: false } }, "The Replay Paper account starts over", false);
  });
}

// ---------------------------------------------------------------------------------------------
// the R:R tool

export function riskInputOf(session: ReplaySession): RiskInput | null {
  const run = session.run;
  if (!run || !session.risk.on) return null;
  const last = session.data?.bars[run.cursor];
  return { entry: session.risk.entry, stop: session.risk.stop, target: session.risk.target, mode: session.risk.mode, amount: Number(session.risk.amount), balance: equityOf(run.account, last?.c ?? 0), entryKind: session.risk.entryKind };
}

/** Puts the three lines around the price: a long's stop below it and target above, a short's the other way. */
export function openRisk(slot: number, buy: boolean, px?: number) {
  update(slot, (s) => {
    if (!s.run || !s.data) return s;
    const last = s.data.bars[s.run.cursor].c;
    const lines = riskLines(px && px > 0 ? px : last, buy, paperMarketOf(s.data, s.szDecimals, s.pxMaxDecimals));
    return { ...s, risk: { ...s.risk, on: true, ...lines }, pick: s.pick?.kind === "price" ? null : s.pick };
  });
}

export function closeRisk(slot: number) {
  update(slot, (s) => ({ ...s, risk: { ...s.risk, on: false } }));
}

/** Turns the lines into an order. */
export function placeRiskTool(slot: number) {
  act(slot, (s, env) => {
    const input = riskInputOf(s);
    if (!input) return { error: "open the R:R tool first" };
    const placed = placeRisk(env.run.account, env.market, input, env.ctx);
    const plan = riskPlan(input, env.market);
    const text = typeof plan === "string" ? "" : `${plan.buy ? "BUY" : "SELL"} ${plan.size} ${s.name} with its stop and target: risk ${money(plan.riskUsd)}, reward ${money(plan.rewardUsd)}, ${plan.r.toFixed(2)}R`;
    return fromPlaced(placed, `${input.entryKind === "limit" ? "Limit" : "Market"} ${text}`);
  }, true);
}

// ---------------------------------------------------------------------------------------------
// the chart

function setPriceField(slot: number, field: PriceField, px: number) {
  const text = String(px);
  update(slot, (s) => {
    const next = { ...s, pick: null };
    switch (field) {
      case "limit":
        return { ...next, ticket: { ...s.ticket, limit: text } };
      case "stop":
        return { ...next, ticket: { ...s.ticket, stop: text } };
      case "rrEntry":
        return { ...next, risk: { ...s.risk, entry: px } };
      case "rrStop":
        return { ...next, risk: { ...s.risk, stop: px } };
      case "rrTarget":
        return { ...next, risk: { ...s.risk, target: px } };
      default: {
        const index = Number(field.slice(4));
        return { ...next, ticket: { ...s.ticket, rungs: s.ticket.rungs.map((row, i) => (i === index ? { ...row, px: text } : row)) } };
      }
    }
  });
}

/** The click the chart was asked for: a start bar, or a price for the field that waits for one. */
export function onPicked(slot: number, picked: Picked | null) {
  const session = sessions.get(slot);
  if (!session?.pick) return;
  if (!picked) {
    armPick(slot, null);
    return;
  }
  if (session.pick.kind === "bar") {
    if (picked.index == null) {
      update(slot, (s) => ({ ...s, startError: "click on one of the bars" }));
      return;
    }
    startAt(slot, picked.index);
    return;
  }
  if (picked.px != null) setPriceField(slot, session.pick.field, picked.px);
}

/** Every line a replaying chart draws: the account's position, orders and exits, and the R:R tool. */
export function replayLevels(session: ReplaySession): ChartLevel[] {
  const run = session.run;
  if (!run || !session.data) return [];
  const levels = paperLevels(run.account, session.szDecimals);
  const input = riskInputOf(session);
  if (input) levels.push(...riskLevels(input, riskPlan(input, paperMarketOf(session.data, session.szDecimals, session.pxMaxDecimals))));
  return levels;
}

/** A line dragged on the chart: the account (or the R:R tool) takes it, or says why not. */
export function moveReplayLine(slot: number, move: LevelMove, px: number): Promise<number> {
  const session = sessions.get(slot);
  if (!session || !isReplayMove(move.kind)) return Promise.reject(new Error("this line does not belong to the replay"));
  if (move.kind === "rr_entry" || move.kind === "rr_stop" || move.kind === "rr_target") {
    const key = move.kind === "rr_entry" ? "entry" : move.kind === "rr_stop" ? "stop" : "target";
    setRisk(slot, { [key]: px } as Partial<RiskTool>);
    return Promise.resolve(px);
  }
  const env = envOf(session);
  if (!env) return Promise.reject(new Error("the replay has no bars yet"));
  let moved: Changed;
  if (move.kind === "paper_limit") moved = moveOrder(env.run.account, env.market, move.oid, px);
  else if (move.kind === "paper_stop") moved = setStop(env.run.account, env.market, px, env.ctx);
  else moved = moveRung(env.run.account, env.market, move.oid, px, env.ctx);
  if (!moved.ok) return Promise.reject(new Error(moved.error));
  const account = moved.account;
  update(slot, (s) => (s.run ? { ...s, run: { ...s.run, account } } : s));
  return Promise.resolve(px);
}

/** A choice of the chart's right-click menu: always the paper account's, whatever the desk is set to. */
export function runPaperMenu(slot: number, action: string, px: number) {
  const session = sessions.get(slot);
  if (!session) return;
  const text = String(px);
  if (action === "paper-buy-limit" || action === "paper-sell-limit") {
    setTicket(slot, { limit: text });
    const buy = action === "paper-buy-limit";
    act(slot, (s, env) => {
      const size = sizeFromText(s.ticket.unit, s.ticket.size, px, s.szDecimals);
      if (typeof size === "string") return { error: size };
      const exits = s.ticket.attach ? exitsFromText(s.ticket.stop, s.ticket.rungs) : null;
      if (typeof exits === "string") return { error: exits };
      const placed = placeOrder(env.run.account, env.market, { kind: "limit", side: buy ? "buy" : "sell", size, px, reduceOnly: s.ticket.reduceOnly, exits }, env.ctx);
      return fromPlaced(placed, `Limit ${buy ? "BUY" : "SELL"} ${size} ${s.name} at ${pxAlone(fmtTickPx(px, s.szDecimals, s.pxMaxDecimals))}: it fills when a bar trades through it`);
    }, true);
  } else if (action === "paper-stop") {
    act(slot, (_, env) => fromPlaced(setStop(env.run.account, env.market, px, env.ctx), `Stop at ${text}`));
  } else if (action === "paper-tp") {
    act(slot, (_, env) => fromPlaced(addRung(env.run.account, env.market, px, env.ctx), `Take-profit rung at ${text}`));
  } else if (action === "paper-rr-long" || action === "paper-rr-short") {
    openRisk(slot, action === "paper-rr-long", px);
  }
}
