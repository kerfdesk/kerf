// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS chip on the sandbox's simulated core: what the page shows of the tasks that programs start through the desk's local
// automation API, and its three routes (`POST /api/bots/pause`, `/resume`, `/cancel`).
//
// The sandbox runs in a browser tab, so no program on the visitor's machine can call an API here: the bots are simulated, and
// the chip says nothing until one is. `?bots=1` in the address starts three of them (a Smart Maker, a TWAP, a scaled ladder,
// each with a client id as a bot would send); the tests start their own with `start`. A simulated task advances with the
// simulated clock the way a passive order fills: a share of its size every second, at a price a few bps inside the market's
// mid, with the fees the Standard tier charges (maker rate, builder rate), and ends `done`. PAUSE BOTS holds the working ones
// (their orders are pulled, the progress stands still) and refuses new ones; RESUME BOTS lets them go on; Cancel ends one as
// the real one does. The shape of the push is the core's (`crates/kerf/src/core_intents.rs`, `ext_bots_view`).

import type { BotState, BotTask, BotsView } from "../botsView";
import { exactCoins } from "./markets.ts";

type Json = Record<string, unknown>;

export interface BotsHost {
  now(): number;
  refuse(message: string, status?: number): never;
  /** the simulated market's mid, or null for a market the sandbox does not have */
  mid(coin: string): number | null;
  /** what the sandbox account holds on a market, signed (0: nothing). Without it the account holds nothing */
  position?(coin: string): number;
}

/** What a simulated bot asks for. */
export interface BotSpec {
  intent: "smart_maker" | "chase_exit" | "scaled_ladder" | "twap";
  coin: string;
  side: "buy" | "sell";
  usd: number;
  client_id?: string;
  /** seconds the task takes to fill in full */
  seconds?: number;
  source?: string;
}

const MAKER_FEE = 0.00015;
const BUILDER_FEE = 0.00005;
const NAMES: Record<BotSpec["intent"], string> = { smart_maker: "Smart Maker", chase_exit: "CHASE EXIT", scaled_ladder: "Scaled Ladder", twap: "Passive TWAP" };

interface Sim {
  task: BotTask;
  /** seconds to fill in full */
  seconds: number;
  /** the time the clock has run, pauses excluded, in seconds */
  ran: number;
  last: number;
}

export class SimBots {
  private sims: Sim[] = [];
  private paused = false;
  /** when PAUSE BOTS was switched on (the reason the chip shows carries it) */
  private pausedAt: number | null = null;
  /** why the desk itself put PAUSE BOTS on (a kill switch), when it did: the chip says it; a person's own press has none */
  private pausedBy: { reason: string; text: string } | null = null;
  private nextId = 7;
  private intents = 0;
  private lastKey = "";
  private lastPush = -Infinity;

  private host: BotsHost;

  constructor(host: BotsHost) {
    this.host = host;
  }

  /** `?bots=1`: three bots at work, as a trader running a few scripts would have. */
  demo() {
    this.start({ intent: "smart_maker", coin: "BTC", side: "buy", usd: 400, client_id: "grid-bot-btc-1", seconds: 140, source: "grid-bot" });
    this.start({ intent: "twap", coin: "ETH", side: "sell", usd: 1500, client_id: "rebalance-eth-0930", seconds: 240, source: "rebalancer" });
    this.start({ intent: "scaled_ladder", coin: "HYPE", side: "buy", usd: 300, client_id: "dip-ladder-hype", seconds: 200, source: "dip-buyer" });
  }

  /** A bot's task, as `POST /intents` would have started it (a test hook; the page cannot start one). */
  start(spec: BotSpec): BotTask {
    const now = this.host.now();
    this.intents += 1;
    const id = this.nextId;
    this.nextId += 1;
    const task: BotTask = {
      task_id: id,
      intent_id: `int-${this.intents}`,
      client_id: spec.client_id ?? `bot-${this.intents}`,
      intent: spec.intent,
      kind: spec.intent,
      coin: spec.coin,
      side: spec.side,
      state: this.paused ? "paused" : "working",
      phase: "resting",
      progress: 0,
      size: null,
      size_usd: spec.usd,
      filled_sz: "0",
      filled_usd: 0,
      avg_px: null,
      fees: { total_usd: 0, exchange_usd: 0, builder_usd: 0, fills: 0, maker_fills: 0 },
      reduce_only: spec.intent === "chase_exit",
      reason: "",
      label: `${NAMES[spec.intent]} ${spec.side === "buy" ? "BUY" : "SELL"} $${spec.usd.toFixed(2)} ${spec.coin} · intent ${spec.client_id ?? `bot-${this.intents}`}`,
      source: spec.source ?? null,
      started_ms: now,
      finished_ms: null,
    };
    this.sims.unshift({ task, seconds: spec.seconds ?? 90, ran: 0, last: now });
    return task;
  }

  /** PAUSE BOTS is on (the proposal queue reads it, as the real core's does) */
  get isPaused(): boolean {
    return this.paused;
  }

  /** The words of why PAUSE BOTS is on, when the desk itself put it on (a kill switch); null for a person's own press or while the bots run. */
  get pauseText(): string | null {
    return this.paused ? (this.pausedBy?.text ?? null) : null;
  }

  /** PAUSE BOTS put on by the desk itself, with its reason (the core's `ext_pause_because`): a hold that is on already keeps the reason it has. */
  pauseBecause(reason: string, text: string): void {
    if (this.paused) return;
    this.pausedBy = { reason, text };
    this.hold(true);
  }

  handles(method: string, path: string): boolean {
    return method === "POST" && (path === "/api/bots" || path === "/api/bots/pause" || path === "/api/bots/resume" || path === "/api/bots/cancel");
  }

  request(_method: string, path: string, body: Json): unknown {
    if (path === "/api/bots") {
      // the sandbox's door: a bot made here has a token that works nowhere (there is no desk behind it)
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "bot";
      const mode = body.mode === "live" ? "live" : "paper";
      return {
        bot: { id: 1, name, mode, coins: exactCoins(Array.isArray(body.coins) ? body.coins : [], (m) => this.host.refuse(m)), max_order_usd: Number(body.max_order_usd) || 0 },
        token: "sandbox-token-0123456789abcdef",
        base_url: "http://127.0.0.1:8787/hl/sandbox-token-0123456789abcdef",
      };
    }
    if (path === "/api/bots/pause") return this.hold(true);
    if (path === "/api/bots/resume") return this.hold(false);
    const id = typeof body.id === "number" ? body.id : -1;
    const sim = this.sims.find((s) => s.task.task_id === id);
    if (!sim) this.host.refuse("no such intent");
    const active = sim!.task.state === "working" || sim!.task.state === "paused";
    if (active) this.end(sim!, "canceled", "cancel requested");
    return { ...sim!.task, cancel_requested: active };
  }

  private hold(paused: boolean): Json {
    if (paused !== this.paused) this.pausedAt = paused ? this.host.now() : null;
    if (!paused) this.pausedBy = null;
    this.paused = paused;
    let held = 0;
    for (const sim of this.sims) {
      const { task } = sim;
      if (task.state !== "working" && task.state !== "paused") continue;
      task.state = paused ? "paused" : "working";
      task.phase = paused ? "paused" : "resting";
      if (paused) held += 1;
    }
    return { paused, held, pulled_ladders: 0 };
  }

  private end(sim: Sim, state: BotState, reason: string) {
    sim.task.state = state;
    sim.task.phase = state;
    sim.task.reason = reason;
    sim.task.finished_ms = this.host.now();
  }

  /** The clock moved: every working task fills a little. */
  step() {
    const now = this.host.now();
    for (const sim of this.sims) {
      const { task } = sim;
      const dt = Math.max(0, (now - sim.last) / 1000);
      sim.last = now;
      if (task.state !== "working") continue;
      sim.ran += dt;
      task.progress = Math.min(1, sim.ran / sim.seconds);
      const usd = task.size_usd ?? 0;
      const filled = usd * task.progress;
      const mid = this.host.mid(task.coin);
      if (mid && filled > 0) {
        // a passive order fills a little inside the mid: a buy under it, a sell over it
        const inside = mid * (task.side === "buy" ? 1 - 0.00012 : 1 + 0.00012);
        task.avg_px = Number(inside.toPrecision(7));
        task.filled_sz = (filled / inside).toFixed(4);
        task.fees.fills = Math.max(1, Math.round(task.progress * 6));
        task.fees.maker_fills = task.fees.fills;
        task.fees.builder_usd = Number((task.intent === "chase_exit" ? 0 : filled * BUILDER_FEE).toFixed(6));
        task.fees.exchange_usd = Number((filled * MAKER_FEE).toFixed(6));
        task.fees.total_usd = Number((task.fees.builder_usd + task.fees.exchange_usd).toFixed(6));
      }
      task.filled_usd = Number(filled.toFixed(2));
      if (task.progress >= 1) this.end(sim, "done", "filled");
    }
  }

  /** The `bots` message: what the core pushes. */
  message(): Json {
    const tasks = this.sims.map((s) => ({ ...s.task }));
    const view: BotsView = {
      api_on: this.sims.length > 0,
      paused: this.paused,
      pause: this.paused ? { reason: this.pausedBy?.reason ?? "requested", text: this.pausedBy?.text ?? "PAUSE BOTS was asked for (the BOTS chip of the desk's page, or POST /pause)", since_ms: this.pausedAt } : null,
      headless: false,
      working: tasks.filter((t) => t.state === "working" || t.state === "paused").length,
      tasks,
    };
    return { t: "bots", ...view };
  }

  /** The message when it changed since the last one (at most twice a second), or when `force`d; nothing while there is nothing to say. */
  push(force = false): Json | null {
    const now = this.host.now();
    // nothing to say, and nothing was ever said: the page has no chip to take it
    if (this.sims.length === 0 && !this.paused && this.lastKey === "") return null;
    const message = this.message();
    const key = JSON.stringify(message);
    if (!force && (key === this.lastKey || now - this.lastPush < 500)) return null;
    this.lastKey = key;
    this.lastPush = now;
    return message;
  }
}
