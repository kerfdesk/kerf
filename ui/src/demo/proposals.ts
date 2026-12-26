// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Agent proposals on the sandbox's simulated core (v1.2.3): the queue the real core keeps (crates/kerf/src/core_proposals.rs), with the same
// statuses, limits, time to live, double confirm and PAPER auto-confirm, and the same routes and refusal codes (the wire contract of stream B):
//
//   GET  /api/proposals?finished=N            the queue, as `state.proposals` has it
//   POST /api/proposals/<id>/confirm          {double?}   executed | failed (409 refused) | 410 expired | 409 not_pending, double_confirm_required, bots_paused
//   POST /api/proposals/<id>/reject           rejected
//   POST /api/proposals/settings              the limits, whole or not at all
//   GET  /api/proposals/scorecard?range=&mode=   the Agent Scorecard (./agentScorecard.ts)
//   POST /api/proposals/simulate              sandbox only: one proposal from the fake agent (the Setup block's test button)
//
// No agent runs in a browser tab, so the proposals come from a fake agent: `propose` is what the MCP tool `propose_order` is on the real desk, and
// the tests reach it through `window.__KERF_SANDBOX__.propose(...)`. A confirm runs the order form's own routes on the simulated desk (`run`),
// so what a proposal becomes is a task or an order like any other: the page never builds the order, it only sends the proposal's id.

import type {
  McpAudit,
  Proposal,
  ProposalMethod,
  ProposalSettings,
  ProposalsFeed,
} from "../types";
import {
  askedMode,
  askedRange,
  simAgentScorecard,
  simScorecard,
} from "./agentScorecard.ts";
import { SimLooks } from "./looks.ts";

type Json = Record<string, unknown>;

export interface ProposalsHost {
  now(): number;
  mode(): "paper" | "live";
  /** PAUSE BOTS is on */
  botsPaused(): boolean;
  /** why the desk itself put PAUSE BOTS on (a kill switch), as the core says it in its refusal */
  botsWhy?(): string | null;
  /** the market as the desk names it, or null for a market the sandbox does not have */
  market(
    coin: string,
  ): {
    coin: string;
    name: string;
    spot: boolean;
    mid: number;
    bid: number;
    ask: number;
    tick: number;
    makerBps: number;
    builderBps: number;
    takerBps: number;
  } | null;
  /** the signed size of the position on a market: 0 for none */
  position(coin: string): number;
  /** the market's data cannot be trusted right now */
  stale(coin: string): boolean;
  /** whether the engine task of a confirmed proposal still works (a strategy that proposes reads it) */
  taskActive?(id: number): boolean;
  oneClick(): boolean;
  /** runs one of the order form's routes on the simulated desk: what it answered, or the words it refused with */
  run(
    path: string,
    body: Json,
  ): { ok: true; data: Json } | { ok: false; error: string };
  /** a row of the execution log */
  log(
    kind: string,
    coin: string,
    detail: string,
    result: string,
    ok: boolean,
  ): void;
  /** any route of the simulated desk, whatever its method (a theme or a layout a person applies goes through the routes Setup and the Layouts menu use): what it answered, or the words it refused with */
  request?(
    method: string,
    path: string,
    body: Json,
  ): { ok: true; data: Json } | { ok: false; error: string };
  /** a `proposal/<event>` row of the MCP audit log, which the real core writes next to the calls of a client */
  audit?(row: McpAudit): void;
  refuse(message: string, status?: number, code?: string): never;
}

export const DEFAULT_TTL_S = 45;
export const MIN_TTL_S = 5;
export const MAX_TTL_S = 300;
const FINISHED_KEEP = 300;
const FINISHED_PUSHED = 20;
const HOUR_MS = 3_600_000;
const MIN_USD = 10;

/** What a fake agent asks for: the arguments of `propose_order`. */
export interface AgentProposal {
  coin: string;
  side: "buy" | "sell";
  size_usd: number;
  method?: ProposalMethod;
  limit_price?: number;
  stop_price?: number;
  urgency?: "passive" | "normal" | "urgent" | null;
  reason?: string;
  ttl_seconds?: number;
  /** the name the agent gives itself (an MCP client's `clientInfo.name`) */
  client?: string;
  /** who is asking: an MCP agent (the default) or a KERF Script strategy that proposes */
  source?: "mcp" | "script";
}

/** What a strategy that proposes asks the queue for (the core's `ScriptAsk`): the order is worked out from the desk's state here. */
export interface ScriptAsk {
  /** the strategy's name: the agent the queue files it under */
  name: string;
  coin: string;
  side: "buy" | "sell";
  /** an entry of this many USD, or ... */
  size_usd?: number;
  /** ... the whole position, valued at the mid now */
  whole_position?: boolean;
  method: "smart_maker" | "chase_exit";
  /** the script's stop-loss, as a share of the mid now: it becomes the exchange stop's price */
  stop_pct?: number;
  reason: string;
  ttl_seconds?: number;
}

/** What a strategy reads of one of its own proposals. */
export interface ScriptStatus {
  status: Proposal["status"];
  status_reason: string | null;
  task_id: number | null;
  task_active: boolean;
}

const round = (value: number, digits: number): number => {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
};

const usd = (value: number): string => `$${value.toFixed(2)}`;

export class SimProposals {
  private pending: Proposal[] = [];
  private finished: Proposal[] = [];
  private settings: ProposalSettings = {
    max_usd_per_proposal: 100,
    max_usd_per_hour: 500,
    max_pending: 10,
    double_confirm_usd: 50,
    double_confirm_is_default: true,
    auto_confirm_paper: false,
    ttl_default_s: DEFAULT_TTL_S,
  };
  private doubleOwn: number | null = null;
  private seq = 0;
  private counter = 0;
  private host: ProposalsHost;
  /** the themes and layouts agents propose: kept apart from the orders (./looks.ts) */
  readonly looks: SimLooks;

  constructor(host: ProposalsHost) {
    this.host = host;
    this.looks = new SimLooks({
      now: () => host.now(),
      mode: () => host.mode(),
      botsPaused: () => host.botsPaused(),
      botsWhy: () => host.botsWhy?.() ?? null,
      waiting: () => this.pending.length,
      maxPending: () => this.settings.max_pending,
      ttlDefault: () => this.settings.ttl_default_s ?? DEFAULT_TTL_S,
      request: (method, path, body) =>
        host.request
          ? host.request(method, path, body)
          : { ok: false, error: "the simulated desk has no such route" },
      log: (kind, coin, detail, result, ok) =>
        host.log(kind, coin, detail, result, ok),
      audit: host.audit ? (row) => host.audit?.(row) : undefined,
      refuse: (message, status, code) => host.refuse(message, status, code),
    });
  }

  /** One line of a proposal's story in the MCP audit log: the real core writes the same rows (`proposal/created`, `/confirmed`, `/executed`...). */
  private note(
    event: string,
    p: Proposal,
    who: McpAudit["transport"],
    error: string | null = null,
  ): void {
    this.host.audit?.({
      t_ms: this.host.now(),
      // an MCP agent is named as it named itself; a strategy says what it is, so one named like an MCP client is not taken for that client
      client:
        p.source === "script"
          ? `script:${p.client ?? "unknown"}`
          : (p.client ?? "unknown"),
      transport: who,
      method: `proposal/${event}`,
      tool: p.source === "script" ? "script_proposal" : "propose_order",
      args: JSON.stringify({
        id: p.id,
        coin: p.coin,
        side: p.side,
        size_usd: p.size_usd,
        method: p.method,
        status: p.status,
        task_id: p.execution?.task_id ?? null,
        cloid: p.execution?.cloid ?? null,
      }),
      ok: error === null || event === "expired" || event === "cancelled",
      error,
      ms: 0,
      bytes: 0,
    });
  }

  private fail(code: string, words: string, status: number): never {
    return this.host.refuse(`${code}: ${words}`, status, code);
  }

  private doubleAt(): number {
    // as the core: no limit per proposal and no own size, no second press
    return (
      this.doubleOwn ??
      (this.settings.max_usd_per_proposal > 0
        ? this.settings.max_usd_per_proposal * 0.5
        : Infinity)
    );
  }

  private settingsView(): ProposalSettings {
    return {
      ...this.settings,
      double_confirm_usd: this.doubleAt(),
      double_confirm_is_default: this.doubleOwn === null,
    };
  }

  // ---- the agent's side

  /**
   * `propose_order`, as the real core takes it: the checks in the real order, a refusal as `<code>: <words>` (what the agent reads), a proposal
   * that waits as the row of the queue. In PAPER with the setting on it is confirmed at once.
   */
  propose(args: AgentProposal): Proposal {
    const host = this.host;
    const now = host.now();
    if (host.botsPaused()) {
      const why = host.botsWhy?.();
      this.fail(
        "bots_paused",
        `PAUSE BOTS is on: no proposal is taken until the bots are resumed${why ? `. Why it is on: ${why}` : ""}`,
        409,
      );
    }
    const market =
      typeof args.coin === "string" ? host.market(args.coin) : null;
    if (!market)
      this.fail(
        "unknown_market",
        `there is no market ${String(args.coin)} on this desk`,
        400,
      );
    const m = market!;
    const method: ProposalMethod = args.method ?? "smart_maker";
    if (args.side !== "buy" && args.side !== "sell")
      this.fail("bad_proposal", "side is buy or sell", 400);
    let size = Number(args.size_usd);
    if (!Number.isFinite(size) || size <= 0)
      this.fail("bad_proposal", "size_usd is a number above zero", 400);
    if (size < MIN_USD)
      this.fail(
        "below_minimum",
        `${usd(size)} is under the exchange's $10 minimum order value`,
        400,
      );
    const isBuy = args.side === "buy";
    if (method === "limit") {
      if (!(Number(args.limit_price) > 0))
        this.fail(
          "bad_proposal",
          "limit_price is needed for the method limit",
          400,
        );
      if (
        isBuy
          ? Number(args.limit_price) >= m.ask
          : Number(args.limit_price) <= m.bid
      )
        this.fail(
          "bad_proposal",
          `a post-only ${isBuy ? "buy at or above the best ask" : "sell at or below the best bid"} would cross the book`,
          400,
        );
    } else if (args.limit_price !== undefined)
      this.fail(
        "bad_proposal",
        "limit_price belongs to the method limit only",
        400,
      );
    if (args.stop_price !== undefined) {
      if (method !== "smart_maker" || m.spot)
        this.fail(
          "bad_proposal",
          "an exchange stop goes with a Smart Maker on a perp only",
          400,
        );
      if (
        isBuy
          ? Number(args.stop_price) >= m.mid
          : Number(args.stop_price) <= m.mid
      )
        this.fail(
          "bad_proposal",
          `the stop of a ${isBuy ? "buy" : "sell"} must stand ${isBuy ? "below" : "above"} the price`,
          400,
        );
    }
    const urgency =
      args.urgency === "normal" || args.urgency === "urgent"
        ? args.urgency
        : null;
    if (urgency && method !== "smart_maker")
      this.fail(
        "bad_proposal",
        `urgency is only for method smart_maker: ${method === "limit" ? "a limit order rests at its price" : "a chase_exit never goes to market"}`,
        400,
      );
    if (method === "chase_exit") {
      const szi = host.position(m.coin);
      if (szi === 0 || szi > 0 === isBuy)
        this.fail(
          "no_position",
          `there is no ${isBuy ? "short" : "long"} position on ${m.name} for a chase exit to close`,
          400,
        );
      // a close only reduces what is held: capped to the position, so what a person reads is the most the confirm can close
      const held = round(Math.abs(szi) * m.mid, 2);
      size = Math.min(size, held);
      if (size < MIN_USD)
        this.fail(
          "below_minimum",
          `the position on ${m.name} is worth ${usd(held)} now, under the ${usd(MIN_USD)} minimum of a passive close on Hyperliquid: close it at market`,
          400,
        );
    }
    const s = this.settings;
    // the dollar limits do not hold a close: a limit must never strand a position (the queue length, the time to live and the confirm still apply)
    const reduces = method === "chase_exit";
    if (
      !reduces &&
      s.max_usd_per_proposal > 0 &&
      size > s.max_usd_per_proposal + 1e-9
    )
      this.fail(
        "limit_per_proposal",
        `this proposal is ${usd(size)}, above the ${usd(s.max_usd_per_proposal)} limit per proposal`,
        400,
      );
    const used = this.hourUsd(now);
    if (
      !reduces &&
      s.max_usd_per_hour > 0 &&
      used + size > s.max_usd_per_hour + 1e-9
    )
      this.fail(
        "limit_per_hour",
        `${usd(used)} was proposed in the last hour; this ${usd(size)} would make ${usd(used + size)}, above the ${usd(s.max_usd_per_hour)} hourly limit`,
        400,
      );
    const waiting = this.pending.length + this.looks.view(0).pending.length;
    if (s.max_pending > 0 && waiting >= s.max_pending)
      this.fail(
        "limit_pending",
        `${waiting} proposals are already waiting, the limit is ${s.max_pending}`,
        400,
      );
    const client = (args.client ?? "sandbox-agent").slice(0, 40) || "unknown";
    const source = args.source ?? "mcp";
    // as the core (core_proposals.rs): an agent names itself, so its name is no key and the agents share the one place of a market; a strategy's name is
    // the person's, and is its own
    const waits = this.pending.find(
      (p) =>
        p.coin === m.coin &&
        (p.source ?? "mcp") === source &&
        (source !== "script" || p.client === client),
    );
    if (waits)
      this.fail(
        "limit_one_per_market",
        `${waits.client === client ? client : "an agent"} already has a proposal waiting on ${m.name}: one per market for agents, whatever the name, until a person decides it or it expires`,
        400,
      );
    const ttl = Math.min(
      MAX_TTL_S,
      Math.max(
        MIN_TTL_S,
        Math.round(args.ttl_seconds ?? s.ttl_default_s ?? DEFAULT_TTL_S),
      ),
    );
    this.counter += 1;
    const id = `pr-${((0x5a17c0de + this.counter * 0x9e3779b1) >>> 0).toString(16).padStart(8, "0").slice(-8)}`;
    const proposal: Proposal = {
      id,
      source,
      client,
      label: `${source}:${client}`,
      coin: m.coin,
      name: m.name,
      side: args.side,
      size_usd: round(size, 2),
      method,
      limit_px: method === "limit" ? Number(args.limit_price) : null,
      stop_px: args.stop_price !== undefined ? Number(args.stop_price) : null,
      ...(urgency ? { urgency } : {}),
      reason: typeof args.reason === "string" ? args.reason.slice(0, 280) : "",
      ttl_s: ttl,
      created_ms: now,
      expires_ms: now + ttl * 1000,
      needs_double_confirm: size > this.doubleAt() + 1e-9,
      status: "pending",
      status_reason: null,
      decided_ms: null,
      decided_by: null,
      mid_at_proposal: m.mid,
      mid_at_decision: null,
      time_to_decision_ms: null,
      estimate: this.estimate(
        m,
        isBuy,
        size,
        method,
        args.limit_price,
        args.urgency ?? undefined,
      ),
      mode: host.mode(),
      network: "mainnet",
      warnings: [],
      execution: null,
      fills: {
        count: 0,
        maker_count: 0,
        sz: 0,
        usd: 0,
        avg_px: null,
        fee_usd: 0,
        builder_fee_usd: 0,
        first_ms: null,
        last_ms: null,
      },
    };
    this.pending.push(proposal);
    this.seq += 1;
    this.note("created", proposal, "core");
    host.log(
      "proposal",
      m.coin,
      `proposal ${id} ${isBuy ? "BUY" : "SELL"} ${usd(size)} ${m.name} (${method}, by ${source}:${client}): waiting for a person`,
      "pending",
      true,
    );
    // PAPER with the setting on: nobody presses anything. A LIVE desk never does this, whatever the setting says.
    if (s.auto_confirm_paper && host.mode() === "paper")
      this.decide(proposal, "auto_paper", false);
    return this.rowOf(proposal, now);
  }

  private estimate(
    m: NonNullable<ReturnType<ProposalsHost["market"]>>,
    isBuy: boolean,
    size: number,
    method: ProposalMethod,
    limit: number | undefined,
    urgency: string | undefined,
  ): Json {
    // the builder rule: what a person confirms is their own order, and it carries no KERF fee
    // (a Smart Maker of normal urgency or more takes what is left at market: it is counted as a taker)
    const takes = urgency === "normal" || urgency === "urgent";
    const feeBps = takes ? m.takerBps : m.makerBps;
    const half = ((m.ask - m.bid) / 2 / m.mid) * 10_000;
    const takerCost = m.takerBps + half;
    const makerCost = m.makerBps - half;
    return {
      available: true,
      mid: m.mid,
      touch_px: isBuy ? m.bid : m.ask,
      expected_px: method === "limit" && limit ? limit : isBuy ? m.bid : m.ask,
      fee_bps: round(feeBps, 3),
      fee_usd: round((size * feeBps) / 10_000, 4),
      slippage_bps: takes ? round(half, 2) : 0,
      market_slippage_bps: round(half, 2),
      market_cost_bps: round(takerCost, 2),
      maker_cost_bps: round(makerCost, 2),
      savings_vs_market_usd: round(
        ((takerCost - makerCost) * size) / 10_000,
        4,
      ),
      half_spread_bps: round(half, 2),
      book_complete: true,
      basis: "the order form's maker-versus-market line",
    };
  }

  /** What an agent may read of a proposal of its own: where it stands, not how to move it (the core's `agent_view`). */
  private agentView(p: Proposal, now: number): Json {
    return {
      id: p.id,
      kind: "order",
      status: p.status,
      status_reason: p.status_reason ?? null,
      coin: p.coin,
      side: p.side,
      size_usd: p.size_usd,
      method: p.method,
      limit_price: p.limit_px ?? null,
      stop_price: p.stop_px ?? null,
      urgency: p.urgency ?? null,
      created_ms: p.created_ms,
      expires_ms: p.expires_ms,
      expires_in_s:
        p.status === "pending"
          ? Math.ceil(Math.max(0, p.expires_ms - now) / 1000)
          : null,
      decided_ms: p.decided_ms ?? null,
      decided_by: p.decided_by ?? null,
      task_id: p.execution?.task_id ?? null,
      fills: { count: p.fills?.count ?? 0, usd: round(p.fills?.usd ?? 0, 2) },
    };
  }

  /** `propose_order` as the MCP tool answers it: the agent's row of the new proposal, its id, the estimate and what happens next. */
  mcpPropose(args: Json, client: string): Json {
    const p = this.propose({ ...(args as unknown as AgentProposal), client });
    const auto = p.status === "executed";
    return {
      ...this.agentView(p, this.host.now()),
      proposal_id: p.id,
      estimate: p.estimate,
      needs_double_confirm: p.needs_double_confirm,
      note: auto
        ? "proposed and confirmed by the desk's PAPER auto-confirm: the paper order is working. Read get_proposals for its fills."
        : "proposed, not placed: a person confirms it at the desk, it expires if nobody does. Read get_proposals to see what became of it.",
    };
  }

  /** `propose_theme` / `propose_layout`: a look proposal waits in a queue of its own (./looks.ts). */
  mcpProposeLook(kind: "theme" | "layout", args: Json, client: string): Json {
    return this.looks.propose(kind, args, client.slice(0, 40));
  }

  /** `get_proposals`: this client's own proposals, what waits (oldest first) and then what was decided (newest first), status only; themes and layouts are rows of their own kind. */
  mcpMine(args: Json, client: string): Json {
    const now = this.host.now();
    const limit = typeof args.limit === "number" ? args.limit : 10;
    const id = typeof args.id === "string" ? args.id.trim() : null;
    const mine = (p: Proposal) =>
      p.client === client.slice(0, 40) && (id === null || p.id === id);
    const orders = (list: Proposal[], waiting: boolean) =>
      list
        .filter(mine)
        .map((p) => ({
          created_ms: p.created_ms,
          waiting,
          row: this.agentView(p, now),
        }));
    const all = [
      ...orders(this.pending, true),
      ...orders(this.finished, false),
      ...this.looks.mine(client.slice(0, 40), id),
    ];
    const waiting = all
      .filter((r) => r.waiting)
      .sort((a, b) => a.created_ms - b.created_ms);
    const decided = all
      .filter((r) => !r.waiting)
      .sort((a, b) => b.created_ms - a.created_ms);
    return {
      proposals: [...waiting, ...decided].slice(0, limit).map((r) => r.row),
      note: "status only: an agent cannot confirm or reject; a person does at the desk",
    };
  }

  /** `get_agent_scorecard`: this client's own row of the card and nobody else's. */
  mcpScorecard(args: Json, client: string): Json {
    const asked = askedRange(
      typeof args.range === "string" ? args.range : null,
    );
    if (!asked) throw new Error("range is session, 24h, 7d or all");
    if (
      args.mode !== undefined &&
      args.mode !== null &&
      askedMode(typeof args.mode === "string" ? args.mode : null, "paper") ===
        null
    )
      throw new Error("mode is paper or live");
    return simAgentScorecard(
      this.host,
      [...this.pending, ...this.finished],
      args,
      client.slice(0, 40),
    ) as Json;
  }

  /** What the agent reads back with `get_proposals` (not the page's concern, here for the tests). */
  rowOf(p: Proposal, now: number): Proposal {
    return {
      ...p,
      expires_in_ms:
        p.status === "pending" ? Math.max(0, p.expires_ms - now) : null,
      warnings: p.status === "pending" ? this.warnings(p) : [],
      estimate: { ...p.estimate },
      execution: p.execution ? { ...p.execution } : null,
      fills: { ...p.fills },
    };
  }

  private warnings(p: Proposal): string[] {
    const out: string[] = [];
    if (p.method === "limit" && !this.host.oneClick())
      out.push(
        "1-click trading is locked: a confirm would be refused, a limit order goes through it",
      );
    if (this.host.stale(p.coin))
      out.push(
        `market data for ${p.name ?? p.coin} is stale: a confirm would be refused`,
      );
    return out;
  }

  private hourUsd(now: number): number {
    // a close (chase_exit) is not counted: it only reduces a position
    return [...this.pending, ...this.finished]
      .filter(
        (p) =>
          p.status !== "rejected" &&
          p.method !== "chase_exit" &&
          now - p.created_ms < HOUR_MS,
      )
      .reduce((sum, p) => sum + p.size_usd, 0);
  }

  // ---- the strategy's side (the core's `ScriptProposalOp`): ask, read what became of its own, take one back. Never confirm or reject.

  /** A strategy's proposal: worked out from the desk's state, then the very `propose` an agent's goes through, so every limit and refusal is the bus's. */
  scriptPropose(ask: ScriptAsk): Proposal {
    const m = this.host.market(ask.coin);
    if (!m)
      this.fail(
        "unknown_market",
        `there is no market ${ask.coin} on this desk`,
        400,
      );
    const market = m!;
    const isBuy = ask.side === "buy";
    let size = ask.size_usd ?? 0;
    if (ask.whole_position) {
      const szi = this.host.position(ask.coin);
      if (szi === 0)
        this.fail(
          "no_position",
          `there is no position on ${ask.coin} to close`,
          400,
        );
      size = round(Math.abs(szi) * market.mid, 2);
    }
    let stop: number | undefined;
    if (ask.method === "smart_maker" && ask.stop_pct !== undefined) {
      if (!(ask.stop_pct > 0 && ask.stop_pct < 50))
        this.fail(
          "bad_proposal",
          "the stop distance of a strategy is above 0% and below 50%",
          400,
        );
      stop = Number(
        (
          market.mid * (isBuy ? 1 - ask.stop_pct / 100 : 1 + ask.stop_pct / 100)
        ).toPrecision(6),
      );
    }
    return this.propose({
      coin: ask.coin,
      side: ask.side,
      size_usd: size,
      method: ask.method,
      stop_price: stop,
      reason: ask.reason,
      ttl_seconds: ask.ttl_seconds,
      client: ask.name,
      source: "script",
    });
  }

  private ownOf(name: string, id: string): Proposal | null {
    return (
      [...this.pending, ...this.finished].find(
        (p) =>
          p.id === id &&
          p.source === "script" &&
          p.client === name.slice(0, 40),
      ) ?? null
    );
  }

  /** What became of one of a strategy's own proposals; null when the desk has none of that id and name. */
  scriptStatus(name: string, id: string): ScriptStatus | null {
    const p = this.ownOf(name, id);
    if (!p) return null;
    const task = p.execution?.task_id ?? null;
    return {
      status: p.status,
      status_reason: p.status_reason ?? null,
      task_id: task,
      task_active: task !== null && (this.host.taskActive?.(task) ?? false),
    };
  }

  /** The strategy takes back a proposal of its own that still waits (cancelled, never sent). */
  scriptWithdraw(name: string, id: string, why: string): void {
    const p = this.ownOf(name, id);
    if (!p || p.status !== "pending") return;
    this.leave(p, "cancelled", `withdrawn by the strategy: ${why}`, null);
    this.host.log(
      "proposal",
      p.coin,
      `proposal ${p.id} ${p.side === "buy" ? "BUY" : "SELL"} ${usd(p.size_usd)} ${p.name} (${p.method}, by ${p.label}): cancelled`,
      `withdrawn by the strategy: ${why}`,
      true,
    );
  }

  // ---- how a proposal leaves the queue

  private leave(
    p: Proposal,
    status: Proposal["status"],
    reason: string | null,
    by: Proposal["decided_by"],
  ) {
    const now = this.host.now();
    this.pending = this.pending.filter((q) => q.id !== p.id);
    p.status = status;
    p.status_reason = reason;
    p.decided_ms = now;
    p.decided_by = by;
    p.time_to_decision_ms = now - p.created_ms;
    p.mid_at_decision = this.host.market(p.coin)?.mid ?? null;
    this.finished.unshift(p);
    if (this.finished.length > FINISHED_KEEP)
      this.finished.length = FINISHED_KEEP;
    this.seq += 1;
    if (status === "rejected") this.note("rejected", p, "desk");
    else if (status === "expired" || status === "cancelled")
      this.note(status, p, "core", reason);
  }

  /** The decision of a person (or of the PAPER setting): the order form's own request, then `executed` or `failed`. */
  private decide(
    p: Proposal,
    by: "desk" | "auto_paper",
    fromRoute: boolean,
  ): Proposal {
    const host = this.host;
    const m = host.market(p.coin);
    const isBuy = p.side === "buy";
    let sent: { ok: true; data: Json } | { ok: false; error: string };
    if (!m) sent = { ok: false, error: `unknown market ${p.coin}` };
    else if (p.method === "limit") {
      sent = host.run("/api/oneclick/order", {
        coin: p.coin,
        is_buy: isBuy,
        px: p.limit_px,
        usd: p.size_usd,
      });
    } else if (p.method === "chase_exit") {
      const held = Math.abs(host.position(p.coin)) * m.mid;
      sent = host.run("/api/positions/chase-exit", {
        coin: p.coin,
        fraction: held > 0 ? Math.min(1, p.size_usd / held) : 1,
      });
    } else {
      sent = host.run("/api/chase/start", {
        coin: p.coin,
        is_buy: isBuy,
        usd: p.size_usd,
        offset_ticks: 0,
        ...(p.urgency ? { urgency: p.urgency } : {}),
        exchange_stop: p.stop_px ? { stop_px: p.stop_px } : undefined,
      });
    }
    this.note("confirmed", p, by);
    if (!sent.ok) {
      this.leave(p, "failed", sent.error, by);
      this.note("failed", p, by, sent.error);
      host.log(
        "proposal",
        p.coin,
        `proposal ${p.id} ${isBuy ? "BUY" : "SELL"} ${usd(p.size_usd)} ${p.name} (${p.method}, by ${p.label}): refused by the desk`,
        sent.error,
        false,
      );
      if (fromRoute) host.refuse(`refused: ${sent.error}`, 409, "refused");
      return p;
    }
    const id = typeof sent.data.id === "number" ? sent.data.id : null;
    p.execution =
      id === null
        ? {
            cloid: `0x${p.id.slice(3).padEnd(32, "0")}`,
            started_ms: host.now(),
          }
        : {
            task_id: id,
            task_label: `chase#${id}`,
            fill_owner: `engine#${id}`,
            started_ms: host.now(),
          };
    this.leave(p, "executed", null, by);
    this.note("executed", p, by);
    host.log(
      "proposal",
      p.coin,
      `proposal ${p.id} ${isBuy ? "BUY" : "SELL"} ${usd(p.size_usd)} ${p.name} (${p.method}, by ${p.label}): started`,
      id === null ? "placed" : `started chase#${id}`,
      true,
    );
    return p;
  }

  /** Every waiting proposal is cancelled: PAUSE BOTS, CANCEL ALL, FLATTEN ALL. */
  clear(by: string) {
    this.looks.clear(by);
    for (const p of [...this.pending]) {
      this.leave(p, "cancelled", `cancelled by ${by}`, null);
      this.host.log(
        "proposal",
        p.coin,
        `proposal ${p.id} ${p.side === "buy" ? "BUY" : "SELL"} ${usd(p.size_usd)} ${p.name} (${p.method}, by ${p.label}): cancelled`,
        `cancelled by ${by}`,
        true,
      );
    }
  }

  /** One tick of the simulated clock: what ran out of time leaves, and PAUSE BOTS (by whatever way it was switched on) clears the queue. */
  step() {
    this.looks.step();
    const now = this.host.now();
    for (const p of [...this.pending]) {
      if (now < p.expires_ms) continue;
      this.leave(p, "expired", `not decided within ${p.ttl_s} s`, null);
      this.host.log(
        "proposal",
        p.coin,
        `proposal ${p.id} ${p.side === "buy" ? "BUY" : "SELL"} ${usd(p.size_usd)} ${p.name} (${p.method}, by ${p.label}): ran out of time`,
        `not decided within ${p.ttl_s} s`,
        true,
      );
    }
    if (this.pending.length > 0 && this.host.botsPaused())
      this.clear("PAUSE BOTS");
  }

  // ---- the page's side

  /** `state.proposals`, and the answer of `GET /api/proposals`. */
  view(finished = FINISHED_PUSHED): ProposalsFeed {
    const now = this.host.now();
    const live = this.host.mode() === "live";
    return {
      pending: this.pending.map((p) => this.rowOf(p, now)),
      finished: this.finished
        .slice(0, finished)
        .map((p) => ({ ...this.rowOf(p, now), fills: { ...p.fills } })),
      finished_total: this.finished.length,
      seq: this.seq,
      mode: this.host.mode(),
      auto_confirm_active: this.settings.auto_confirm_paper && !live,
      bots_paused: this.host.botsPaused(),
      settings: this.settingsView(),
      used: {
        hour_usd: round(this.hourUsd(now), 2),
        pending: this.pending.length,
        look_pending: this.looks.view(0).pending.length,
      },
      looks: this.looks.view(finished),
      ttl: {
        default_s: this.settings.ttl_default_s ?? DEFAULT_TTL_S,
        min_s: MIN_TTL_S,
        max_s: MAX_TTL_S,
      },
      note: null,
    };
  }

  handles(_method: string, path: string): boolean {
    return (
      path === "/api/proposals" ||
      path.startsWith("/api/proposals/") ||
      this.looks.handles(path)
    );
  }

  request(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Json,
  ): unknown {
    if (this.looks.handles(path)) return this.looks.request(method, path, body);
    if (method === "GET" && path === "/api/proposals") {
      const asked = Number(query.get("finished"));
      return this.view(
        Number.isFinite(asked) && asked > 0
          ? Math.min(300, Math.floor(asked))
          : 50,
      );
    }
    if (method === "GET" && path === "/api/proposals/scorecard") {
      const range = askedRange(query.get("range"));
      if (!range)
        this.host.refuse("range is session, 24h, 7d or all", 400, "error");
      const mode = askedMode(query.get("mode"), this.host.mode());
      if (!mode) this.host.refuse("mode is paper or live", 400, "error");
      return simScorecard(
        this.host,
        [...this.pending, ...this.finished],
        range!,
        mode!,
      );
    }
    if (method !== "POST") this.host.refuse(`${path}: not a route`, 404);
    if (path === "/api/proposals/settings") return this.change(body);
    if (path === "/api/proposals/simulate") return this.simulate(body);
    const match = /^\/api\/proposals\/([^/]+)\/(confirm|reject)$/.exec(path);
    if (!match) return this.host.refuse(`${path}: not a route`, 404);
    return match[2] === "confirm"
      ? this.confirm(match[1], body)
      : this.reject(match[1]);
  }

  private find(id: string): { p: Proposal; waiting: boolean } {
    const waiting = this.pending.find((p) => p.id === id);
    if (waiting) return { p: waiting, waiting: true };
    const done = this.finished.find((p) => p.id === id);
    if (done) return { p: done, waiting: false };
    return this.fail("not_found", `no proposal ${id}`, 404);
  }

  private confirm(id: string, body: Json): Proposal {
    const { p, waiting } = this.find(id);
    if (!waiting)
      this.fail("not_pending", `this proposal is already ${p.status}`, 409);
    const now = this.host.now();
    if (now >= p.expires_ms) {
      this.leave(p, "expired", `not decided within ${p.ttl_s} s`, null);
      this.fail(
        "expired",
        `this proposal ran out of time (${p.ttl_s} s): nothing was sent`,
        410,
      );
    }
    if (this.host.botsPaused())
      this.fail("bots_paused", "PAUSE BOTS is on: nothing was sent", 409);
    if (p.needs_double_confirm && body.double !== true)
      this.fail(
        "double_confirm_required",
        `this proposal is above ${usd(this.doubleAt())}: confirm it twice`,
        409,
      );
    return this.rowOf(this.decide(p, "desk", true), now);
  }

  private reject(id: string): Proposal {
    // a theme or a layout is rejected by the same route
    const look = this.looks.reject(id);
    if (look) return look as unknown as Proposal;
    const { p, waiting } = this.find(id);
    if (!waiting)
      this.fail("not_pending", `this proposal is already ${p.status}`, 409);
    this.leave(p, "rejected", "rejected at the desk", "desk");
    this.host.log(
      "proposal",
      p.coin,
      `proposal ${p.id} ${p.side === "buy" ? "BUY" : "SELL"} ${usd(p.size_usd)} ${p.name} (${p.method}, by ${p.label}): rejected at the desk`,
      "rejected",
      true,
    );
    return this.rowOf(p, this.host.now());
  }

  /** `POST /api/proposals/settings`: any of the six, whole or not at all (the core's ranges and words). */
  private change(body: Json): ProposalSettings {
    const next = { ...this.settings };
    let own = this.doubleOwn;
    const number = (key: string, lo: number, hi: number): number => {
      const value = body[key];
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < lo ||
        value > hi
      )
        this.host.refuse(
          `${key} is a number from ${lo} to ${hi}`,
          400,
          "error",
        );
      return value as number;
    };
    // null or 0: no limit, as the core takes it (owner 19.12)
    const none = (key: string) => body[key] === null || body[key] === 0;
    for (const key of Object.keys(body)) {
      if (
        ["max_usd_per_proposal", "max_usd_per_hour", "max_pending"].includes(
          key,
        ) &&
        none(key)
      ) {
        (next as Json)[key] = 0;
        continue;
      }
      switch (key) {
        case "max_usd_per_proposal":
          next.max_usd_per_proposal = number(key, 10, 100_000);
          break;
        case "max_usd_per_hour":
          next.max_usd_per_hour = number(key, 10, 1_000_000);
          break;
        case "max_pending": {
          const value = body[key];
          if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value < 1 ||
            value > 50
          )
            this.host.refuse(
              "max_pending is a whole number from 1 to 50, or empty for no limit",
              400,
              "error",
            );
          next.max_pending = value as number;
          break;
        }
        case "double_confirm_usd":
          own = body[key] === null ? null : number(key, 1, 1_000_000);
          break;
        case "auto_confirm_paper":
          if (typeof body[key] !== "boolean")
            this.host.refuse(
              "auto_confirm_paper is true or false",
              400,
              "error",
            );
          next.auto_confirm_paper = body[key] as boolean;
          break;
        case "ttl_default_s": {
          const value = body[key];
          if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value < MIN_TTL_S ||
            value > MAX_TTL_S
          )
            this.host.refuse(
              `ttl_default_s is a whole number of seconds from ${MIN_TTL_S} to ${MAX_TTL_S}`,
              400,
              "error",
            );
          next.ttl_default_s = value as number;
          break;
        }
        case "agent_bot": {
          const value = body[key];
          if (
            value !== null &&
            (typeof value !== "number" || !Number.isInteger(value) || value < 1)
          )
            this.host.refuse("agent_bot is a bot's id, or null", 400, "error");
          next.agent_bot = value as number | null;
          break;
        }
        default:
          this.host.refuse(
            `unknown setting '${key}' (the settings are: max_usd_per_proposal, max_usd_per_hour, max_pending, double_confirm_usd, auto_confirm_paper, ttl_default_s, agent_bot)`,
            400,
            "error",
          );
      }
    }
    if (
      next.max_usd_per_hour > 0 &&
      next.max_usd_per_proposal > 0 &&
      next.max_usd_per_hour < next.max_usd_per_proposal
    )
      this.host.refuse(
        "the limit per hour cannot be smaller than the limit per proposal",
        400,
        "error",
      );
    this.settings = next;
    this.doubleOwn = own;
    this.seq += 1;
    this.host.audit?.({
      t_ms: this.host.now(),
      client: "desk",
      transport: "desk",
      method: "proposal/settings",
      tool: null,
      args: JSON.stringify(body),
      ok: true,
      error: null,
      ms: 0,
      bytes: 0,
    });
    this.host.log(
      "proposal",
      "",
      "proposal limits were changed",
      "saved",
      true,
    );
    return this.settingsView();
  }

  /** The Setup block's test button: one proposal from the fake agent, on the market the desk shows. */
  private simulate(body: Json): Proposal {
    const coin =
      typeof body.coin === "string" && this.host.market(body.coin)
        ? body.coin
        : "BTC";
    const m = this.host.market(coin);
    const isBuy = !m || m.spot || this.host.position(coin) <= 0;
    return this.propose({
      coin,
      side: isBuy ? "buy" : "sell",
      size_usd: 20,
      reason:
        "Test proposal from the sandbox's simulated agent. Confirm it to see a Smart Maker start, or reject it: nothing here is real.",
      client: "sandbox-agent",
    });
  }
}
