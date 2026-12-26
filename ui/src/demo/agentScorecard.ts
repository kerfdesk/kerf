// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Agent Scorecard on the sandbox's simulated core (v1.2.3): the card the real core builds (crates/kerf/src/agent_scorecard.rs), with a fake
// history so /demo and the browser tests show a populated card, and the proposals the visitor makes in the sandbox added on top.
//
//   GET /api/proposals/scorecard?range=session|24h|7d|all&mode=paper|live
//
// The history is a table of what three fake agents did over the last days (what they proposed, what became of it, and for an executed one what
// its fills came to), written relative to the sandbox's clock and its current prices, so it never goes stale. It is added up here by a port of
// the core's maths: counts, how long decisions took, P&L after fees with the open part marked apart, markouts, slippage, the shadow of what was
// not executed. Everything is simulated: nothing here is a record of a real order.

import type { AgentCounts, AgentExecuted, AgentHorizon, AgentMeasure, AgentRow, AgentScorecardFeed, AgentScorecardMode, AgentScorecardRange, AgentShadowSum, AgentSpread, Proposal, ProposalMethod, ProposalStatus } from "../types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STORE_LIMIT = 300;
const SESSION_AGE_MS = 45 * MIN;

export interface ScorecardHost {
  now(): number;
  /** the mode the simulated desk is in */
  mode(): AgentScorecardMode;
}

/** What the core keeps of one proposal that the card reads. */
interface Item {
  agent: string;
  mode: AgentScorecardMode;
  created: number;
  status: ProposalStatus;
  by: "desk" | "auto_paper" | null;
  coin: string;
  side: "buy" | "sell";
  size: number;
  method: ProposalMethod;
  decisionMs: number | null;
  fill: Fill | null;
  /** the price at +30 s and +5 min as a move from the mid at the decision, percent; null: the market had no price then */
  shadow: [number | null, number | null] | "unmeasured" | null;
}

/** What the fills of an executed proposal came to, in the units the core adds up. */
interface Fill {
  /** the part of the size filled on the proposal's own side */
  filled: number;
  /** the entry price against the mid when it was proposed, bps (negative: better than the mid) */
  entryBps: number;
  feeBps: number;
  /** the part of what was bought that its own exchange stop (or the chase exit itself) closed, and the move it realized, bps */
  closed?: { fraction: number; moveBps: number };
  /** the part of the entry that left the position by an order that is not the agent's (a click, a rule): not valued, only counted */
  elsewhere?: number;
  /** the markouts of the fills, bps; none: not measured yet */
  m5?: number;
  m30?: number;
  /** the entry against the named limit price, bps (limit proposals) */
  limitBps?: number;
  /** how far the market is now from the entry price, bps in the position's favour (what is open is marked by it) */
  driftBps: number;
}

type Agent = "night-desk" | "research-bot" | "momentum";

const f = (agent: Agent, mode: AgentScorecardMode, age: number, status: ProposalStatus, by: Item["by"], coin: string, side: "buy" | "sell", size: number, method: ProposalMethod, decisionS: number | null, fill: Fill | null, shadow: Item["shadow"]): Item => ({
  agent,
  mode,
  created: -age,
  status,
  by,
  coin,
  side,
  size,
  method,
  decisionMs: decisionS === null ? null : decisionS * 1000,
  fill,
  shadow,
});

/** Ages are in ms before now (kept negative in `created`, resolved against the clock when the card is built). */
const HISTORY: Item[] = [
  // cursor in PAPER: the busiest agent, confirmed by hand
  f("night-desk", "paper", 25 * MIN, "executed", "desk", "BTC", "buy", 60, "smart_maker", 4.2, { filled: 1, entryBps: -0.6, feeBps: 1.5, m5: 1.8, m30: 3.1, driftBps: 6 }, null),
  f("night-desk", "paper", 70 * MIN, "executed", "desk", "ETH", "sell", 40, "smart_maker", 6.8, { filled: 1, entryBps: -0.9, feeBps: 1.5, closed: { fraction: 0.6, moveBps: 38 }, m5: -0.7, m30: 2.4, driftBps: -4 }, null),
  f("night-desk", "paper", 3 * HOUR, "rejected", "desk", "HYPE", "buy", 50, "smart_maker", 7.5, null, [0.45, 1.2]),
  f("night-desk", "paper", 7 * HOUR, "expired", null, "BTC", "sell", 30, "smart_maker", 45, null, [-0.1, -0.35]),
  f("night-desk", "paper", 20 * HOUR, "executed", "desk", "BTC", "buy", 80, "limit", 3.1, { filled: 0.9, entryBps: -1.4, feeBps: 1.5, limitBps: -0.4, m5: -2.2, m30: -3.5, driftBps: 3 }, null),
  f("night-desk", "paper", 2 * DAY, "rejected", "desk", "ETH", "buy", 100, "smart_maker", 12.4, null, [-0.6, -1.1]),
  f("night-desk", "paper", 10 * HOUR, "executed", "desk", "BTC", "sell", 45, "chase_exit", 5.9, { filled: 1, entryBps: 0.4, feeBps: 1.5, closed: { fraction: 1, moveBps: 18 }, m5: 2.9, m30: 5.2, driftBps: 0 }, null),
  f("night-desk", "paper", 5 * DAY, "cancelled", null, "BTC", "buy", 20, "smart_maker", 20, null, [null, null]),
  // research-bot in PAPER: its proposals run at once (Auto-confirm in PAPER)
  f("research-bot", "paper", 40 * MIN, "executed", "auto_paper", "ETH", "buy", 25, "smart_maker", 0, { filled: 1, entryBps: -0.3, feeBps: 1.5, elsewhere: 0.3, m5: 0.9, m30: 1.7, driftBps: 3 }, null),
  f("research-bot", "paper", 95 * MIN, "executed", "auto_paper", "BTC", "buy", 25, "smart_maker", 0, { filled: 0.6, entryBps: -0.5, feeBps: 1.5, closed: { fraction: 0.5, moveBps: 12 }, m5: -0.4, m30: -1.2, driftBps: -2 }, null),
  f("research-bot", "paper", 30 * HOUR, "rejected", "desk", "HYPE", "sell", 30, "smart_maker", 16.2, null, [0.2, 0.8]),
  f("research-bot", "paper", 6 * DAY, "expired", null, "ETH", "buy", 25, "smart_maker", 45, null, "unmeasured"),
  // momentum in PAPER: asks too much, and is mostly turned down
  f("momentum", "paper", 2 * HOUR, "rejected", "desk", "BTC", "buy", 100, "smart_maker", 3.4, null, [-0.25, -0.7]),
  f("momentum", "paper", 26 * HOUR, "rejected", "desk", "ETH", "sell", 90, "smart_maker", 2.2, null, [0.3, 0.9]),
  f("momentum", "paper", 3 * DAY, "rejected", "desk", "HYPE", "buy", 75, "smart_maker", 4.8, null, [-0.5, 0.2]),
  // cursor in LIVE: small sizes, one executed
  f("night-desk", "live", 2 * HOUR, "executed", "desk", "BTC", "buy", 20, "smart_maker", 9.1, { filled: 1, entryBps: -0.2, feeBps: 2.1, m5: 0.8, m30: 1.1, driftBps: 2 }, null),
  f("night-desk", "live", 1 * DAY, "rejected", "desk", "ETH", "buy", 20, "smart_maker", 5.6, null, [-0.3, -0.5]),
];

/** What the limits refused: agent, mode, minutes ago. */
const REFUSALS: { agent: Agent; mode: AgentScorecardMode; age: number }[] = [
  { agent: "momentum", mode: "paper", age: 2 * HOUR + 5 * MIN },
  { agent: "momentum", mode: "paper", age: 26 * HOUR },
  { agent: "night-desk", mode: "paper", age: 3 * DAY },
];

const median = (values: number[]): number | null => {
  const v = [...values].sort((a, b) => a - b);
  if (v.length === 0) return null;
  return v.length % 2 === 1 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
};
const p90 = (values: number[]): number | null => {
  const v = [...values].sort((a, b) => a - b);
  return v.length === 0 ? null : v[Math.min(v.length, Math.max(1, Math.ceil(v.length * 0.9))) - 1];
};
const spread = (values: number[]): AgentSpread => ({ n: values.length, median_ms: median(values) === null ? null : Math.round(median(values) as number), p90_ms: p90(values) });

const measure = (n: number, usd: number, notional: number): AgentMeasure => (notional > 0 ? { n, usd, bps: (usd / notional) * 10_000, notional } : { n: 0, usd: null, bps: null, notional: 0 });

/** What one executed item's fills came to, as the core adds them up on the proposal. */
function totals(item: Item) {
  const fill = item.fill as Fill;
  const inUsd = item.size * fill.filled;
  const closedUsd = fill.closed ? inUsd * fill.closed.fraction : 0;
  const isChaseExit = item.method === "chase_exit";
  // a chase exit's own fills are the close: everything it filled is closing, nothing of it is open
  const outUsd = isChaseExit ? 0 : closedUsd;
  const realized = fill.closed ? (isChaseExit ? inUsd : closedUsd) * (fill.closed.moveBps / 10_000) : 0;
  const fees = (inUsd + outUsd) * (fill.feeBps / 10_000);
  return { inUsd, outUsd, realized, fees, volume: inUsd + outUsd };
}

function horizon(items: Item[], index: 0 | 1): AgentHorizon {
  const h: AgentHorizon = { measured: 0, waiting: 0, unknown: 0, pnl_usd: null, bps: null, why: null };
  let pnl = 0;
  let size = 0;
  for (const item of items) {
    const move = Array.isArray(item.shadow) ? item.shadow[index] : null;
    if (move === null || move === undefined) {
      h.unknown += 1;
      continue;
    }
    h.measured += 1;
    pnl += (item.side === "buy" ? 1 : -1) * item.size * (move / 100);
    size += item.size;
  }
  if (h.measured > 0) {
    h.pnl_usd = pnl;
    h.bps = (pnl / size) * 10_000;
  } else {
    h.why = items.length === 0 ? "nothing was rejected, expired or cancelled in this range" : "the market had no current price at this horizon, or the proposal was recorded before the Scorecard measured it";
  }
  return h;
}

const shadowSum = (items: Item[]): AgentShadowSum => ({ count: items.length, h30s: horizon(items, 0), h5m: horizon(items, 1) });

function row(label: string, list: Item[], refused: number, marks: boolean, mode: AgentScorecardMode): AgentRow {
  const counts: AgentCounts = { proposed: list.length, pending: 0, confirmed_desk: 0, confirmed_auto: 0, executed: 0, failed: 0, rejected: 0, expired: 0, cancelled: 0, refused_limits: refused };
  const confirm: number[] = [];
  const reject: number[] = [];
  for (const item of list) {
    counts[item.status === "pending" ? "pending" : item.status] += 1;
    if (item.status === "executed" || item.status === "failed") {
      if (item.by === "desk") counts.confirmed_desk += 1;
      if (item.by === "auto_paper") counts.confirmed_auto += 1;
      if (item.decisionMs !== null) confirm.push(item.decisionMs);
    }
    if (item.status === "rejected" && item.decisionMs !== null) reject.push(item.decisionMs);
  }
  const executedItems = list.filter((item) => item.status === "executed");
  const notRun = list.filter((item) => item.status === "rejected" || item.status === "expired" || item.status === "cancelled");
  const [source, client] = [label.split(":")[0], label.slice(label.indexOf(":") + 1)];
  return {
    key: label,
    label,
    source,
    client,
    first_ms: list.length ? Math.min(...list.map((i) => i.created)) : null,
    last_ms: list.length ? Math.max(...list.map((i) => i.created)) : null,
    counts,
    confirm_ms: spread(confirm),
    reject_ms: spread(reject),
    executed: executed(executedItems, marks, mode),
    shadow: { all: shadowSum(notRun), rejected: shadowSum(notRun.filter((i) => i.status === "rejected")) },
  };
}

function executed(list: Item[], marks: boolean, mode: AgentScorecardMode): AgentExecuted {
  const filled = list.filter((item) => item.fill && item.fill.filled > 0);
  let size = 0;
  let inUsd = 0;
  let volume = 0;
  let fees = 0;
  let realized = 0;
  let openProposals = 0;
  let openUsd = 0;
  let openMark = 0;
  let ownExitUsd = 0;
  let elsewhereUsd = 0;
  // what the agent's own CHASE EXITs closed, per market and direction of the position (an exit that sells closes a long); they take their part
  // of the agent's entries first, oldest entry first (the core's `allocate_opens`)
  const exits = new Map<string, number>();
  for (const item of list) {
    if (item.method === "chase_exit" && item.fill) exits.set(`${item.coin}|${item.side === "sell"}`, (exits.get(`${item.coin}|${item.side === "sell"}`) ?? 0) + totals(item).inUsd);
  }
  const owned = new Map<Item, number>();
  for (const item of [...list].sort((a, b) => a.created - b.created)) {
    if (item.method === "chase_exit" || !item.fill) continue;
    const t = totals(item);
    const key = `${item.coin}|${item.side === "buy"}`;
    const take = Math.max(0, Math.min(t.inUsd - t.outUsd, exits.get(key) ?? 0));
    exits.set(key, (exits.get(key) ?? 0) - take);
    owned.set(item, take);
  }
  const m5 = { n: 0, usd: 0, notional: 0 };
  const m30 = { n: 0, usd: 0, notional: 0 };
  const slip = { n: 0, usd: 0, notional: 0 };
  const lim = { n: 0, usd: 0, notional: 0 };
  for (const item of list) {
    size += item.size;
    if (!item.fill) continue;
    const t = totals(item);
    inUsd += t.inUsd;
    volume += t.volume;
    fees += t.fees;
    realized += t.realized;
    const fill = item.fill;
    if (fill.m5 !== undefined) Object.assign(m5, { n: m5.n + 1, usd: m5.usd + (t.inUsd * fill.m5) / 10_000, notional: m5.notional + t.inUsd });
    if (fill.m30 !== undefined) Object.assign(m30, { n: m30.n + 1, usd: m30.usd + (t.inUsd * fill.m30) / 10_000, notional: m30.notional + t.inUsd });
    Object.assign(slip, { n: slip.n + 1, usd: slip.usd + (t.inUsd * fill.entryBps) / 10_000, notional: slip.notional + t.inUsd });
    if (fill.limitBps !== undefined) Object.assign(lim, { n: lim.n + 1, usd: lim.usd + (t.inUsd * fill.limitBps) / 10_000, notional: lim.notional + t.inUsd });
    const held = item.method === "chase_exit" ? 0 : t.inUsd - t.outUsd;
    const own = owned.get(item) ?? 0;
    const elsewhere = Math.min(held - own, t.inUsd * (fill.elsewhere ?? 0));
    ownExitUsd += own;
    elsewhereUsd += elsewhere;
    const open = held - own - elsewhere;
    if (open > 1e-9) {
      openProposals += 1;
      openUsd += open;
      openMark += open * (fill.driftBps / 10_000);
    }
  }
  const x: AgentExecuted = {
    proposals: list.length,
    with_fills: filled.length,
    size_usd: size,
    filled_usd: inUsd,
    fill_ratio: list.length > 0 && size > 0 ? inUsd / size : null,
    volume_usd: volume,
    fees_usd: fees,
    builder_fee_usd: fees * 0.3,
    realized_usd: filled.length > 0 ? realized : null,
    pnl_usd: filled.length > 0 ? realized - fees : null,
    pnl_why: filled.length > 0 ? null : "nothing of an executed proposal has been filled yet",
    open: { proposals: openProposals, usd_at_entry: openUsd, mark_usd: null, closed_elsewhere_usd: elsewhereUsd, closed_by_own_exit_usd: ownExitUsd, why: null },
    net_usd: null,
    markout_5s: measure(m5.n, m5.usd, m5.notional),
    markout_30s: measure(m30.n, m30.usd, m30.notional),
    slippage_vs_mid: measure(slip.n, slip.usd, slip.notional),
    slippage_vs_limit: measure(lim.n, lim.usd, lim.notional),
  };
  if (openProposals > 0) {
    if (marks) x.open.mark_usd = openMark;
    else x.open.why = `this desk is not running in ${mode}: its positions cannot be priced now`;
  }
  x.net_usd = x.pnl_usd === null ? null : openProposals === 0 ? x.pnl_usd : x.open.mark_usd === null ? null : x.pnl_usd + x.open.mark_usd;
  return x;
}

const RANGES: Record<AgentScorecardRange, (now: number) => number> = {
  session: (now) => now - SESSION_AGE_MS,
  "24h": (now) => now - DAY,
  "7d": (now) => now - 7 * DAY,
  all: () => 0,
};

/** One of the sandbox's own proposals as the card reads it (the fake agent's: no fills are simulated for a proposal). */
function ownItem(p: Proposal): Item {
  const decided = p.time_to_decision_ms ?? null;
  return {
    agent: p.client || "unknown",
    mode: p.mode === "live" ? "live" : "paper",
    created: p.created_ms,
    status: p.status,
    by: p.decided_by ?? null,
    coin: p.coin,
    side: p.side,
    size: p.size_usd,
    method: p.method,
    decisionMs: decided,
    fill: null,
    shadow: p.status === "rejected" || p.status === "expired" || p.status === "cancelled" ? "unmeasured" : null,
  };
}

/** The route's answer. `own`: what the sandbox's fake agent proposed in this visit. */
export function simScorecard(host: ScorecardHost, own: readonly Proposal[], range: AgentScorecardRange, mode: AgentScorecardMode): AgentScorecardFeed {
  const now = host.now();
  const since = RANGES[range](now);
  const history: Item[] = HISTORY.map((item) => ({ ...item, created: now + item.created }));
  // the visit's own proposals carry the label the real core gives an MCP client
  const all = [...history, ...own.map(ownItem)].filter((item) => item.mode === mode);
  const groups = new Map<string, Item[]>();
  for (const item of all.filter((i) => i.created >= since)) {
    const label = `mcp:${item.agent}`;
    groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  const refused = new Map<string, number>();
  for (const r of REFUSALS.filter((r) => r.mode === mode && now - r.age >= since)) {
    const label = `mcp:${r.agent}`;
    refused.set(label, (refused.get(label) ?? 0) + 1);
    if (!groups.has(label)) groups.set(label, []);
  }
  const marks = mode === host.mode();
  const rows = [...groups.entries()]
    .map(([label, list]) => row(label, list, refused.get(label) ?? 0, marks, mode))
    .sort((a, b) => b.counts.proposed - a.counts.proposed || a.label.localeCompare(b.label));
  const finished = all.filter((i) => i.status !== "pending");
  const oldest = finished.length ? Math.min(...finished.map((i) => i.created)) : null;
  return {
    mode,
    // where a real desk names its network: "Paper on a made-up market: this desk's mode" (16 characters at most, src/agentScorecard.ts)
    network: "a made-up market",
    range,
    since_ms: since,
    now_ms: now,
    truncated: false,
    store: { kept: finished.length, limit: STORE_LIMIT, full: false, oldest_ms: oldest },
    marks_available: marks,
    rows,
  };
}

/** `get_agent_scorecard` as the sandbox's MCP server answers it: the caller's own row alone, whoever else is on the card. */
export function simAgentScorecard(host: ScorecardHost, own: readonly Proposal[], args: Record<string, unknown>, client: string): Record<string, unknown> {
  const range = (typeof args.range === "string" ? args.range : "7d") as AgentScorecardRange;
  const mode = (typeof args.mode === "string" ? args.mode : host.mode()) as AgentScorecardMode;
  const card = simScorecard(host, own, range, mode);
  const label = `mcp:${client || "unknown"}`;
  const mine = card.rows.filter((r) => r.label === label);
  return { ...card, rows: mine, agent: label, note: mine.length === 0 ? "this agent has no proposal in this range: the card fills in as proposals are decided and filled" : "only this agent's own numbers: another agent's are not visible here. Reading this places nothing" };
}

/** The sandbox's range and mode words, refused as the core refuses them. */
export function askedRange(value: string | null): AgentScorecardRange | null {
  const asked = value ?? "7d";
  return asked === "session" || asked === "24h" || asked === "7d" || asked === "all" ? asked : null;
}

export function askedMode(value: string | null, fallback: AgentScorecardMode): AgentScorecardMode | null {
  const asked = value ?? fallback;
  return asked === "paper" || asked === "live" ? asked : null;
}

/** How many proposals the fake history holds in a mode (a test counts against it). */
export const fakeHistorySize = (mode: AgentScorecardMode): number => HISTORY.filter((item) => item.mode === mode).length;
