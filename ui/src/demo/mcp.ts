// The MCP panel on the sandbox's simulated core, and the simulated MCP server behind its Inspector.
//
// An MCP server is a part of the desk (kerf.exe): it listens on the machine and answers an assistant's
// calls, and a web page can do neither. So the panel shows the server switch as the desk has it, off, and
// refuses to switch it on or to hand out a token, in plain words. What the page does have is the
// Inspector, and for that this file answers the same JSON-RPC 2.0 messages the real server does
// (`initialize`, `tools/list`, `tools/call`, with the same tool names, the same closed input schemas and the
// same shapes of answer as crates/kerf/src/mcp_tools.rs) from the simulated market: the book and the order
// flow signals of `micro.ts`, the whales and liquidation zones of `xray.ts`, the paper desk's journal and
// risk, an order flow profile from the simulated recording and a backtest by the sandbox's script engine.
// Every number comes from that simulation and the Inspector says so; the calls it makes are in this
// panel's audit log and clients list, as the real server's are.

import type { Micro, McpAudit, McpClient, McpTool, McpView, Xray, XrayMagnet } from "../types";
import { SANDBOX_VERSION } from "./version.ts";

type Json = Record<string, unknown>;

/** The tools of the desk's server, as its tool list names them (the descriptions are the desk's own). */
export const SANDBOX_TOOLS: readonly Pick<McpTool, "name" | "title" | "description">[] = [
  { name: "get_market_microstructure", title: "Market microstructure", description: "Order book imbalance, VPIN, absorptions and spread of a market, as the desk reads them now." },
  { name: "get_orderflow_profile", title: "Order flow profile", description: "Aggressive buying and selling by price over a window, with the point of control and the value area, from the desk's recording." },
  { name: "get_whale_activity", title: "Whale activity", description: "The large taker orders X-Ray saw on a market and the accounts behind them." },
  { name: "analyze_trade_journal", title: "Trade journal analysis", description: "Your fills, fees and markouts over a range, summed up." },
  { name: "get_portfolio_risk", title: "Portfolio risk", description: "Positions, margin, liquidation distances and exposure of the account." },
  { name: "run_script_backtest", title: "Script backtest", description: "Runs a KERF Script over a market's history and answers its report. Only with --mcp-allow-backtest and read-only switched off." },
];

export const SANDBOX_MCP_REASON = "The MCP server is a part of the desk (kerf.exe): it listens on your machine, and a web page cannot. It does not run in this browser sandbox.";

/** The inputs of each tool, as `tools/list` gives them: closed schemas (a name they do not list is refused). */
const SCHEMAS: Record<string, Json> = {
  get_market_microstructure: {
    type: "object",
    properties: {
      coin: { type: "string", description: "the market as Hyperliquid names it: BTC, ETH, HYPE, xyz:NVDA, kPEPE, HYPE/USDC" },
      levels: { type: "integer", minimum: 1, maximum: 20, default: 10, description: "book levels a side" },
    },
    required: ["coin"],
    additionalProperties: false,
  },
  get_orderflow_profile: {
    type: "object",
    properties: {
      coin: { type: "string" },
      minutes: { type: "integer", minimum: 5, maximum: 1440, default: 60 },
      bucket: { type: "number", exclusiveMinimum: 0, description: "price step of the profiles (default about 5 bps of the price)" },
    },
    required: ["coin"],
    additionalProperties: false,
  },
  get_whale_activity: {
    type: "object",
    properties: {
      coin: { type: "string", description: "a market (default: the one selected in the desk)" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      min_usd: { type: "number", minimum: 0, description: "only orders at least this large" },
    },
    additionalProperties: false,
  },
  analyze_trade_journal: {
    type: "object",
    properties: {
      range: { type: "string", enum: ["session", "7d", "30d", "all"], default: "30d" },
      coin: { type: "string", description: "also answer this market's row of the per-market table" },
    },
    additionalProperties: false,
  },
  get_portfolio_risk: { type: "object", properties: {}, additionalProperties: false },
  run_script_backtest: {
    type: "object",
    properties: {
      source: { type: "string", description: "the KERF Script (docs/kerf-script.md)" },
      coin: { type: "string" },
      interval: { type: "string", enum: ["1m", "5m", "15m", "30m", "1h", "4h"], default: "15m" },
      bars: { type: "integer", minimum: 50, maximum: 5000, default: 500 },
      inputs: { type: "object", additionalProperties: { type: "number" } },
      config: {
        type: "object",
        properties: {
          order_usd: { type: "number" },
          initial_equity: { type: "number" },
          slippage_bps: { type: "number" },
          use_funding: { type: "boolean" },
          stop_loss_pct: { type: "number" },
          take_profit_pct: { type: "number" },
        },
        additionalProperties: false,
      },
    },
    required: ["source", "coin"],
    additionalProperties: false,
  },
};

/** What a market is in the simulation, for the tools that read one. */
export interface MarketFacts {
  coin: string;
  name: string;
  kind: "spot" | "hip3_perp" | "perp";
  mid: number;
  tick: number;
  spreadBps: number | null;
  mark: number;
  oracle: number | null;
  /** the funding rate of an hour, as a fraction; null for a spot market */
  funding: number | null;
  openInterestUsd: number | null;
  dayVolumeUsd: number;
  bids: [number, number][];
  asks: [number, number][];
}

/** What the simulated server reads of the simulated desk. */
export interface McpHost {
  now(): number;
  selected(): string;
  /** the market, with `levels` book levels a side; null when the desk lists no such market */
  market(coin: string, levels: number): MarketFacts | null;
  micro(coin: string): Micro | null;
  xray(): Xray;
  zones(coin: string): XrayMagnet[];
  /** one of the desk's own GET routes, as the page reads it (`/api/record/flow?...`) */
  read(path: string): unknown;
  /** one of the desk's question routes (a POST that changes nothing) */
  ask(path: string, body: Json): unknown;
  /** the state the page is sent: positions, exposure, orders */
  state(): Json;
  rules(): { count: number; paused: boolean };
}

const MAX_AUDIT = 200;
const MAX_ARGS = 300;
const round = (value: number, digits: number): number => {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
};

/** A round price step of about 5 bps of `px`, not under the tick (the core's `profile_bucket`). */
export function profileBucket(px: number, tick: number): number {
  if (!(Number.isFinite(px) && px > 0)) return Math.max(tick, Number.MIN_VALUE);
  const raw = px * 0.0005;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power;
  return tick > 0 ? Math.max(1, Math.round(step / tick)) * tick : step;
}

/** The point of control and the 70 % value area of a profile of `[level, buy, sell]` (the core's `value_area`). */
export function valueArea(profile: readonly [number, number, number][], bucket: number): { poc: number; low: number; high: number } | null {
  const volumes = profile.map(([, buy, sell]) => buy + sell);
  const total = volumes.reduce((a, b) => a + b, 0);
  if (profile.length === 0 || !(total > 0)) return null;
  let poc = 0;
  volumes.forEach((v, i) => {
    if (v > volumes[poc]) poc = i;
  });
  let lo = poc;
  let hi = poc;
  let inside = volumes[poc];
  while (inside < total * 0.7 && (lo > 0 || hi + 1 < volumes.length)) {
    const below = lo > 0 ? volumes[lo - 1] : -1;
    const above = hi + 1 < volumes.length ? volumes[hi + 1] : -1;
    if (above >= below) {
      hi += 1;
      inside += above;
    } else {
      lo -= 1;
      inside += below;
    }
  }
  return { poc: profile[poc][0] + bucket / 2, low: profile[lo][0], high: profile[hi][0] + bucket };
}

/** JSON-RPC error codes, as the real server's. */
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const INVALID_REQUEST = -32600;

export class SimMcp {
  private readOnly = true;
  private refuse: (message: string) => never;
  private host: McpHost | null;
  private audit: McpAudit[] = [];
  private clients: McpClient[] = [];

  constructor(refuse: (message: string) => never, host: McpHost | null = null) {
    this.refuse = refuse;
    this.host = host;
  }

  /** The tools the simulated server offers: the five readers, and the backtest once read-only is off. */
  private offered(): { name: string; title: string; description: string; backtest: boolean }[] {
    return SANDBOX_TOOLS.filter((tool) => tool.name !== "run_script_backtest" || !this.readOnly).map((tool) => ({ ...tool, backtest: tool.name === "run_script_backtest" }));
  }

  view(): McpView {
    return {
      enabled: false,
      read_only: this.readOnly,
      // the simulated server is as if the desk had been started with --mcp-allow-backtest: read-only is the one switch
      backtest_flag: true,
      tools: SANDBOX_TOOLS.map((tool) => ({ ...tool, enabled: false, why_off: "MCP is off" })),
      http: { url: "http://127.0.0.1:8787/mcp" },
      stdio: { command: "kerf", args: ["--mcp", "--config", "kerf.toml"] },
      client_config: { mcpServers: { kerf: { command: "kerf", args: ["--mcp", "--config", "kerf.toml"] } } },
      token_hint: null,
      clients: this.clients.map((client) => ({ ...client })),
      audit: this.audit.map((row) => ({ ...row })),
    };
  }

  /** `POST /api/mcp/config` */
  config(body: Json): McpView {
    if (body.enabled === true) this.refuse(SANDBOX_MCP_REASON);
    if (typeof body.read_only === "boolean") this.readOnly = body.read_only;
    return this.view();
  }

  /** `POST /api/mcp/token` and `/api/mcp/rotate-token` */
  token(): never {
    return this.refuse(`${SANDBOX_MCP_REASON} There is no token to copy.`);
  }

  // the simulated server: `POST /mcp`

  /**
   * One JSON-RPC message, answered as the real server answers it: an HTTP status and a body (a result, or an
   * error; nothing at all, status 202, for a notification). The call is written to the audit log.
   */
  rpc(message: unknown): { status: number; body: unknown } {
    const host = this.host;
    const started = performance.now();
    const msg = typeof message === "object" && message !== null && !Array.isArray(message) ? (message as Json) : null;
    if (!msg) return { status: 400, body: this.error(null, INVALID_REQUEST, Array.isArray(message) ? "batches are not supported: send one message at a time" : "not JSON") };
    if (typeof msg.method !== "string") return { status: 202, body: null };
    if (msg.jsonrpc !== "2.0") return { status: 400, body: this.error(msg.id ?? null, INVALID_REQUEST, 'jsonrpc must be "2.0"') };
    if (msg.id === undefined || msg.id === null) return { status: 202, body: null };
    const id = msg.id;
    const params = (typeof msg.params === "object" && msg.params !== null ? msg.params : {}) as Json;
    let body: Json;
    let tool: string | null = null;
    let args = "";
    let failure: string | null = null;
    switch (msg.method) {
      case "initialize": {
        const info = (typeof params.clientInfo === "object" && params.clientInfo !== null ? params.clientInfo : {}) as Json;
        this.remember(typeof info.name === "string" ? info.name : "unknown", typeof info.version === "string" ? info.version : "");
        body = this.result(id, {
          protocolVersion: ["2025-06-18", "2025-03-26", "2024-11-05"].includes(String(params.protocolVersion)) ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "kerf", title: "KERF desk (read-only, simulated)", version: SANDBOX_VERSION },
          instructions: "This is the browser sandbox's simulator of KERF's MCP server: the tools answer from a simulated market. No tool places, changes or cancels an order.",
        });
        args = shown(params);
        break;
      }
      case "ping":
        body = this.result(id, {});
        break;
      case "tools/list":
        body = this.result(id, {
          tools: this.offered().map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: SCHEMAS[t.name],
            annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: !t.backtest, openWorldHint: false },
          })),
        });
        break;
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const given = params.arguments === undefined ? {} : params.arguments;
        tool = name;
        args = shown(given);
        if (!SANDBOX_TOOLS.some((t) => t.name === name)) {
          failure = `there is no tool ${JSON.stringify(name)}`;
          body = this.error(id, INVALID_PARAMS, failure);
        } else if (!this.offered().some((t) => t.name === name)) {
          failure = this.readOnly ? "switch read-only off in Setup -> MCP to offer backtests" : "start the desk with --mcp-allow-backtest to offer backtests";
          body = this.error(id, INVALID_PARAMS, failure);
        } else if (typeof given !== "object" || given === null || Array.isArray(given)) {
          failure = "arguments must be an object";
          body = this.error(id, INVALID_PARAMS, failure);
        } else if (!host) {
          failure = "the simulated desk is not there";
          body = this.error(id, INVALID_PARAMS, failure);
        } else {
          try {
            const value = this.call(host, name, given as Json);
            body = this.result(id, { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError: false });
          } catch (error) {
            // a tool that ran and failed answers a result the model can read
            failure = error instanceof Error ? error.message : String(error);
            body = this.result(id, { content: [{ type: "text", text: failure }], isError: true });
          }
        }
        break;
      }
      case "resources/list":
        body = this.result(id, { resources: [] });
        break;
      default:
        failure = `method ${JSON.stringify(msg.method)} is not served here`;
        body = this.error(id, METHOD_NOT_FOUND, failure);
        args = shown(params);
    }
    if (msg.method !== "ping") {
      const client = this.clients[0]?.name ?? "unknown";
      this.touch();
      this.audit.unshift({
        t_ms: host ? host.now() : Date.now(),
        client,
        transport: "http",
        method: msg.method,
        tool,
        args,
        ok: failure === null,
        error: failure,
        ms: Math.round((performance.now() - started) * 10) / 10,
        bytes: JSON.stringify(body).length,
      });
      if (this.audit.length > MAX_AUDIT) this.audit.length = MAX_AUDIT;
    }
    return { status: 200, body };
  }

  private result(id: unknown, result: unknown): Json {
    return { jsonrpc: "2.0", id, result };
  }

  private error(id: unknown, code: number, message: string): Json {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  private remember(name: string, version: string) {
    this.clients = this.clients.filter((client) => !(client.name === name && client.transport === "http"));
    this.clients.unshift({ name, version, transport: "http", last_ms: this.host?.now() ?? Date.now() });
    this.clients.length = Math.min(this.clients.length, 8);
  }

  private touch() {
    if (this.clients[0]) this.clients[0].last_ms = this.host?.now() ?? Date.now();
  }

  // the tools

  private call(host: McpHost, name: string, args: Json): unknown {
    const only = (allowed: string[]) => {
      const extra = Object.keys(args).find((key) => !allowed.includes(key));
      if (extra) throw new Error(`unknown argument '${extra}' (this tool takes: ${allowed.join(", ") || "no arguments"})`);
    };
    const coin = (required: boolean): string | null => {
      const value = args.coin;
      if (value === undefined || value === null) {
        if (required) throw new Error("coin is a market name such as BTC, ETH or xyz:NVDA");
        return null;
      }
      if (typeof value !== "string" || value.trim() === "" || value.length > 40) throw new Error("coin is a market name such as BTC, ETH or xyz:NVDA");
      return value.trim();
    };
    const int = (key: string, lo: number, hi: number, fallback: number): number => {
      const value = args[key];
      if (value === undefined || value === null) return fallback;
      if (typeof value !== "number" || !Number.isInteger(value) || value < lo || value > hi) throw new Error(`${key} is a whole number from ${lo} to ${hi}`);
      return value;
    };
    const num = (key: string, lo: number, above = false): number | null => {
      const value = args[key];
      if (value === undefined || value === null) return null;
      if (typeof value !== "number" || !Number.isFinite(value) || (above ? value <= lo : value < lo)) throw new Error(`${key} is a number ${above ? "above" : "of at least"} ${lo}`);
      return value;
    };
    switch (name) {
      case "get_market_microstructure": {
        only(["coin", "levels"]);
        const c = coin(true) as string;
        return this.microstructure(host, c, int("levels", 1, 20, 10));
      }
      case "get_orderflow_profile": {
        only(["coin", "minutes", "bucket"]);
        const c = coin(true) as string;
        return this.orderflow(host, c, int("minutes", 5, 1_440, 60), num("bucket", 0, true));
      }
      case "get_whale_activity": {
        only(["coin", "limit", "min_usd"]);
        return this.whales(host, coin(false), int("limit", 1, 100, 20), num("min_usd", 0) ?? 0);
      }
      case "analyze_trade_journal": {
        only(["range", "coin"]);
        const range = args.range === undefined || args.range === null ? "30d" : args.range;
        if (typeof range !== "string") throw new Error("range is session, 7d, 30d or all");
        return this.journal(host, range, coin(false));
      }
      case "get_portfolio_risk":
        only([]);
        return this.risk(host);
      default: {
        only(["source", "coin", "interval", "bars", "inputs", "config"]);
        return this.backtest(host, args, coin(true) as string, int("bars", 50, 5_000, 500));
      }
    }
  }

  private microstructure(host: McpHost, coin: string, levels: number): Json {
    const market = host.market(coin, levels);
    if (!market) throw new Error(`there is no market ${coin} on mainnet`);
    const side = (rows: [number, number][]) => {
      let cum = 0;
      return rows.slice(0, levels).map(([px, sz]) => {
        cum += px * sz;
        return { px, sz, usd: round(px * sz, 2), cum_usd: round(cum, 2) };
      });
    };
    const micro = host.micro(coin);
    return {
      coin: market.coin,
      name: market.name,
      network: "mainnet",
      kind: market.kind,
      followed: true,
      following_until_ms: null,
      mid: market.mid,
      tick: market.tick,
      spread_bps: market.spreadBps,
      mark: market.mark,
      oracle: market.oracle,
      funding_1h_bps: market.funding === null ? null : market.funding * 10_000,
      funding_apr_pct: market.funding === null ? null : market.funding * 24 * 365 * 100,
      open_interest_usd: market.openInterestUsd,
      day_volume_usd: market.dayVolumeUsd,
      book: { bids: side(market.bids), asks: side(market.asks), time_ms: host.now() },
      flow: micro,
      note: micro === null || micro.vpin === null ? "VPIN needs about a minute of trades after the desk starts following a market" : "OBI: -1 all asks .. +1 all bids within ~10 levels; VPIN: 0 balanced .. 1 one-sided aggressive flow",
    };
  }

  private orderflow(host: McpHost, coin: string, minutes: number, asked: number | null): Json {
    const market = host.market(coin, 1);
    if (!market) throw new Error(`there is no market ${coin} on mainnet`);
    coin = market.coin;
    const bucket = asked ?? profileBucket(market.mid, market.tick);
    const to = host.now();
    const from = to - minutes * 60_000;
    const query = `coin=${encodeURIComponent(coin)}&from=${from}&to=${to}&bucket=${bucket}`;
    const flow = host.read(`/api/record/flow?${query}&interval=60000`) as { bars: { t_ms: number; buy: number; sell: number; buy_usd: number; sell_usd: number; trades: number }[]; profile: [number, number, number][]; coverage: { intervals: [number, number][]; first_ms: number | null }; dropped: number; truncated: boolean };
    let oi: Json;
    try {
      const read = host.read(`/api/record/oi-profile?${query}`) as { totals: Json & { new_longs: number; new_shorts: number; longs_closing: number; shorts_closing: number }; levels: (Json & { level: number; new_longs: number; new_shorts: number; longs_closing: number; shorts_closing: number })[]; unplaced_oi: number; intervals: number; skipped: number };
      const t = read.totals;
      const by = [...read.levels].sort((a, b) => Math.abs(b.new_longs - b.longs_closing) + Math.abs(b.new_shorts - b.shorts_closing) - (Math.abs(a.new_longs - a.longs_closing) + Math.abs(a.new_shorts - a.shorts_closing)));
      oi = {
        new_longs: round(t.new_longs, 6),
        new_shorts: round(t.new_shorts, 6),
        longs_closing: round(t.longs_closing, 6),
        shorts_closing: round(t.shorts_closing, 6),
        net_longs: round(t.new_longs - t.longs_closing, 6),
        net_shorts: round(t.new_shorts - t.shorts_closing, 6),
        unplaced_oi: round(read.unplaced_oi, 6),
        intervals: read.intervals,
        skipped_intervals: read.skipped,
        levels: by.slice(0, 8).map((l) => ({ level: l.level, new_longs: round(l.new_longs, 6), new_shorts: round(l.new_shorts, 6), longs_closing: round(l.longs_closing, 6), shorts_closing: round(l.shorts_closing, 6) })),
        units: "coins",
      };
    } catch (error) {
      oi = { error: (error as Error).message };
    }
    const sum = flow.bars.reduce((s, bar) => ({ buy: s.buy + bar.buy, sell: s.sell + bar.sell, buyUsd: s.buyUsd + bar.buy_usd, sellUsd: s.sellUsd + bar.sell_usd, trades: s.trades + bar.trades }), { buy: 0, sell: 0, buyUsd: 0, sellUsd: 0, trades: 0 });
    let cvd = 0;
    const heavy = [...flow.profile].sort((a, b) => b[1] + b[2] - (a[1] + a[2])).slice(0, 12);
    const area = valueArea(flow.profile, bucket);
    const covered = flow.coverage.intervals.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);
    return {
      coin,
      from_ms: from,
      to_ms: to,
      bucket,
      mid: market.mid,
      totals: { buy: round(sum.buy, 6), sell: round(sum.sell, 6), delta: round(sum.buy - sum.sell, 6), buy_usd: round(sum.buyUsd, 2), sell_usd: round(sum.sellUsd, 2), delta_usd: round(sum.buyUsd - sum.sellUsd, 2), trades: sum.trades, units: "coins and USD" },
      cvd_by_minute: flow.bars.map((bar) => {
        cvd += bar.buy - bar.sell;
        return [bar.t_ms, round(cvd, 6)];
      }),
      volume_profile: { poc: area?.poc ?? null, value_area_low: area?.low ?? null, value_area_high: area?.high ?? null, heaviest_levels: heavy.map(([level, buy, sell]) => ({ level, buy: round(buy, 6), sell: round(sell, 6), delta: round(buy - sell, 6) })) },
      open_interest_profile: oi,
      coverage: { recorded_share: to > from ? round(covered / (to - from), 3) : 0, intervals: flow.coverage.intervals, first_record_ms: flow.coverage.first_ms, dropped_records: flow.dropped, truncated: flow.truncated },
      note: "from this desk's own recording of Hyperliquid's trades and open interest; where it was not recording there is no data (in the sandbox the recording is the simulated market's, kept in this page)",
    };
  }

  private whales(host: McpHost, coinArg: string | null, limit: number, minUsd: number): Json {
    const asked = coinArg ?? host.selected();
    const market = host.market(asked, 1);
    if (!market) throw new Error(`there is no market ${asked} on mainnet`);
    const coin = market.coin;
    const xray = host.xray();
    return {
      coin,
      mid: market.mid > 0 ? market.mid : null,
      enabled: xray.status.enabled,
      large_orders: xray.rows
        .filter((row) => row.coin === coin && row.usd >= minUsd)
        .slice(0, limit)
        .map((row) => ({
          t_ms: row.t_ms,
          side: row.buy ? "buy" : "sell",
          usd: round(row.usd, 2),
          px: row.px,
          size: row.sz,
          prints: row.prints,
          account: row.taker,
          tag: row.tag,
          intent: row.intent_label ?? row.intent,
          confirmed: row.confirmed,
          position_before: row.before_szi,
          position_after: row.after_szi,
          source: row.source,
        })),
      accounts: xray.whales.slice(0, 20),
      liquidation_zones: host.zones(coin),
      scanner: xray.status,
      note: "only the accounts X-Ray read, not the whole market; an intent without confirmed=true is estimated from the account's last read (the accounts of the sandbox are simulated)",
    };
  }

  private journal(host: McpHost, range: string, coin: string | null): Json {
    if (!["session", "7d", "30d", "all"].includes(range)) throw new Error("range is session, 7d, 30d or all");
    const by = host.read(`/api/journal?range=${range}`) as { rows: { coin: string }[]; network: string; mode: string };
    const analytics = host.read(`/api/analytics?range=${range}`);
    const answer: Json = { range, network: by.network, mode: by.mode, analytics, by_market: by, skipped_lines: 0 };
    if (coin) answer.market = by.rows.find((row) => row.coin === coin) ?? { coin, note: "no fills of this market in the range" };
    return answer;
  }

  private risk(host: McpHost): Json {
    const state = host.state();
    const positions = (state.positions as Json[]).filter((p) => Number(p.szi) !== 0);
    let stress: unknown;
    try {
      stress = host.ask("/api/positions/stress", {});
    } catch (error) {
      stress = { note: (error as Error).message };
    }
    const orders = state.orders as unknown[];
    const rules = host.rules();
    const dms = state.dms as { enabled: boolean; until_ms: number | null };
    const engines = ["chases", "routers", "twaps", "ladders", "pairs"].reduce((sum, key) => sum + ((state[key] as { outcome?: unknown; finished_ms?: unknown; state?: string }[]) ?? []).filter((e) => !e.outcome && !e.finished_ms && e.state !== "closed").length, 0);
    return {
      network: "mainnet",
      mode: "paper",
      account: null,
      account_value: null,
      positions: positions.map((p) => {
        const size = Number(p.szi);
        return {
          coin: p.coin,
          side: size > 0 ? "long" : "short",
          size,
          notional_usd: round(Number(p.notional), 2),
          entry_px: p.entry_px,
          mark_px: p.mark_px,
          unrealized_pnl: round(Number(p.upnl), 2),
          margin_used: typeof p.margin_used === "number" ? round(p.margin_used, 2) : null,
          leverage: p.leverage ?? null,
          cross: p.cross ?? null,
          liquidation_px: p.liquidation_px ?? null,
          liquidation_distance_pct: null,
          exchange_stop: null,
          adl_rank: null,
        };
      }),
      engines_working: engines,
      open_orders: orders.length,
      dead_mans_switch: { enabled: dms.enabled, armed_until_ms: dms.until_ms },
      rules,
      stress,
      as_of_ms: host.now(),
      note: "paper mode: simulated positions on a simulated market; no liquidation prices",
    };
  }

  private backtest(host: McpHost, args: Json, coin: string, bars: number): Json {
    const interval = args.interval === undefined || args.interval === null ? "15m" : args.interval;
    if (typeof interval !== "string" || !["1m", "5m", "15m", "30m", "1h", "4h"].includes(interval)) throw new Error(`interval is 1m, 5m, 15m, 30m, 1h or 4h, not ${String(interval)}`);
    const source = typeof args.source === "string" && args.source.trim() !== "" ? args.source : null;
    if (!source) throw new Error("source is the script's text");
    const body: Json = { source, coin, interval, bars };
    if (args.inputs !== undefined && args.inputs !== null) body.inputs = args.inputs;
    if (args.config !== undefined && args.config !== null) body.config = args.config;
    const answer = host.ask("/api/script/backtest", body) as { output: { market: unknown; ok: unknown; error: unknown; settings: unknown }; report: Json & { trades?: unknown[]; equity?: unknown[]; curve?: unknown[]; drawdown_curve?: unknown[] } };
    const report = { ...answer.report };
    if (Array.isArray(report.trades)) {
      const total = report.trades.length;
      report.trades = report.trades.slice(0, 25);
      report.trades_shown = report.trades.length;
      report.trades_total = total;
    }
    for (const key of ["equity", "curve", "drawdown_curve"] as const) {
      const series = report[key];
      if (Array.isArray(series) && series.length > 200) report[key] = Array.from({ length: 200 }, (_, i) => series[Math.floor((i * (series.length - 1)) / 199)]);
    }
    return { market: answer.output.market, ok: answer.output.ok, errors: answer.output.error, settings: answer.output.settings, report, note: "a backtest over simulated history: it placed no order" };
  }
}

/** The arguments as the audit log shows them: compact JSON, cut short. */
function shown(args: unknown): string {
  const text = JSON.stringify(args) ?? "";
  return text.length <= MAX_ARGS ? text : `${text.slice(0, MAX_ARGS)}...`;
}
