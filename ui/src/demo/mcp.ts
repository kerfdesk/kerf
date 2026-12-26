// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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
  // v1.3: the two that read the desk's one cost calculation (src/cost.ts here, hl_core::cost in the desk)
  { name: "estimate_cost", title: "Estimate an order's cost", description: "What an order of a dollar amount on a market would cost right now, from the desk's own cost calculation over the live book, three ways side by side: taker (crosses now: the taker fee and the walk through the book, no KERF fee), limit (the person's own resting limit or Smart Maker: the maker fee, no KERF fee) and algo (a post-only order of a KERF algorithm such as Passive TWAP: the maker fee and KERF's fee at the account's tier). Each way has its fees, KERF's part of them, its price against the mid, and the total in dollars, in basis points and per $1M traded. A resting order may never fill: its estimate is the cost of the fill when it comes. Funding is not included. It reads; it does not trade." },
  { name: "explain_fill", title: "Explain a fill", description: "One fill of this desk's Execution Journal taken apart by the desk's own cost calculation: its fees and whose they are (the exchange's, KERF's), its price against the mid when its order was sent and when its ticket was opened, the overrun of a stop past its trigger, the markouts 1 s, 5 s and 30 s after it, and what the same fill would have paid in fees as a taker. The answer has the numbers and a few lines of plain words. A number that cannot be known is null. It reads; it does not trade." },
  { name: "run_script_backtest", title: "Script backtest", description: "Runs a KERF Script over a market's history and answers its report. Only with --mcp-allow-backtest and read-only switched off." },
  // v1.2.3: the two tools that propose (offered with read-only off): the proposals come from the fake agent's queue, ./proposals.ts
  { name: "propose_order", title: "Propose an order", description: "Proposes one order to the person at the desk. It does NOT place it: the proposal waits in the desk's queue, the person confirms or rejects it with one key on the desk's own page, and only a confirmed one is sent, through the same engines and guards as an order typed by hand. It expires after ttl_seconds (5 to 300; the desk's own default, 45 s unless the person changed it) if nobody decides, and is cancelled by PAUSE BOTS, CANCEL ALL and FLATTEN ALL. The desk's limits apply (by default $100 a proposal, $500 an hour, 10 waiting, one waiting per market for you): a refusal names the limit. Methods: smart_maker (a passive order that follows the touch; stop_price attaches an exchange stop; urgency normal or urgent lets it take what is left through the spread after 60 s or 15 s, passive never takes), limit (a post-only order at limit_price) and chase_exit (a reduce-only passive close of part or all of a position: side is the closing side, size_usd the part). The answer has the proposal id, its status (pending), when it expires and an estimate of its fee and slippage. reason is shown to the person: plain words, at most 280 characters. Read get_proposals for what became of it." },
  { name: "get_proposals", title: "My proposals", description: "The status of the proposals this agent made: pending, executed (the desk started the order, with its task id and the fills so far), rejected, expired (nobody decided in time), cancelled (PAUSE BOTS, CANCEL ALL or FLATTEN ALL) or failed (the desk's own guards refused it when the person confirmed). Status only: an agent cannot confirm, reject or change a proposal." },
  { name: "get_agent_scorecard", title: "My scorecard", description: "How this agent's proposals did, from the desk's own records: how many were proposed, confirmed (by a person or by the PAPER auto-confirm), rejected, expired, cancelled or refused by a limit; how long decisions took; for the executed ones the volume, the P&L after fees (realized, with what is still open marked to market and kept apart), the fees, the markouts 5 s and 30 s after each fill, the slippage against the price at the proposal and the fill ratio; and for the ones that were not executed what the proposed size would have been worth 30 s and 5 min after the decision (no fees, no slippage). Only this agent's own row, for one mode (PAPER and LIVE are never added together) and range. A number that cannot be known is null. It reads; it does not trade." },
  { name: "propose_theme", title: "Propose a theme", description: "Proposes a look for the desk (a theme) to the person at the desk. It does NOT change the look: the proposal waits in the desk's queue, the person previews it on the page (a preview saves nothing) and applies it or rejects it, and only an applied one is written, to kerf-theme.toml, through the same save as Setup > Appearance (the theme that was there is kept as kerf-theme.toml.bak and one click puts it back). theme has the structure of the theme file: name, author, colors and chart (token name -> #rgb, #rrggbb or #rrggbbaa), fonts (numbers, labels, headings: family, size_px, weight), shape, borders, panels (opacity), background (a plain image file name that already sits in the config folder, with dim and blur_px: never a URL or a path) and effects. The desk checks it as it checks a theme file and refuses at this call what a file would refuse, and also a key it does not know (a file only leaves it out): the refusal names the key and why, and no proposal is made. Text is plain words: no < or >. It expires after ttl_seconds (5 to 300; the desk's own default, 45 s unless the person changed it) if nobody decides, and is cancelled by PAUSE BOTS, CANCEL ALL and FLATTEN ALL. One theme waits for you at a time; all the proposals waiting together are held to the desk's limit. A theme is not an order: it never counts toward the dollar limits or your scorecard. reason is shown to the person: plain words, at most 280 characters. Read get_proposals for what became of it." },
  { name: "propose_layout", title: "Propose a layout", description: "Proposes an arrangement of the desk (a layout: the panels and where they stand, the tab, the charts, the look settings of a saved layout) to the person at the desk. It does NOT change the screen: the proposal waits in the desk's queue and the person sees the panels it holds, applies it or rejects it; an applied one is saved as a NEW saved layout named after you and the title you gave (never over another layout) and the person switches to it. layout is the layout member of one entry of a KERF layouts export file (v is 1 or 2; a version 2 layout holds a workspace of panels), name is its short title (at most 40 characters). The desk checks it as the page's import checks a layouts file and refuses at this call what the import refuses (no version, a newer format, a workspace with more than 120 parts or 10 levels, more than 128 KiB): the refusal says why and no proposal is made. What an import leaves out (a panel of a kind this desk does not have) is left out when it is applied, and script code is never taken. Text is plain words: no < or >. It expires after ttl_seconds (5 to 300; the desk's own default, 45 s unless the person changed it) and is cancelled by PAUSE BOTS, CANCEL ALL and FLATTEN ALL. One layout waits for you at a time. A layout is not an order and never counts toward the dollar limits or your scorecard. reason is shown to the person: plain words, at most 280 characters. Read get_proposals for what became of it." },
];

/** The tools that propose: offered only with read-only off, and the only ones that ask for anything. */
const PROPOSAL_TOOLS: readonly string[] = ["propose_order", "get_proposals", "get_agent_scorecard", "propose_theme", "propose_layout"];
/** The two that propose a look: besides read-only being off, "May propose themes and layouts" is on (it is, unless a person switched it off). */
const LOOK_TOOLS: readonly string[] = ["propose_theme", "propose_layout"];
/** The tools that put something in the queue: not reads (`readOnlyHint: false`). */
const CREATING_TOOLS: readonly string[] = ["propose_order", "propose_theme", "propose_layout"];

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
  estimate_cost: {
    type: "object",
    properties: {
      coin: { type: "string", description: "the market, as the desk names it (BTC, xyz:NVDA, HYPE/USDC)" },
      is_buy: { type: "boolean" },
      usd: { type: "number", exclusiveMinimum: 0, description: "the order's dollar amount" },
      method: { type: "string", enum: ["taker", "limit", "algo"], default: "taker", description: "the way the answer leads with" },
      px: { type: "number", exclusiveMinimum: 0, description: "the price of the limit (default: the best price of its side)" },
      urgency: { type: "string", enum: ["passive", "normal", "urgent", "now"], default: "passive", description: "the urgency of the Smart Maker in the outlook" },
      twap_s: { type: "number", exclusiveMinimum: 0, maximum: 86400, default: 300, description: "the duration of the Passive TWAP in the outlook, in seconds" },
    },
    required: ["coin", "is_buy", "usd"],
    additionalProperties: false,
  },
  explain_fill: {
    type: "object",
    properties: {
      trade_id: { type: "integer", minimum: 0, description: "the fill's trade id, as the journal and its CSV name it" },
      coin: { type: "string", description: "its market, when the id alone is not enough (PAPER numbers its trades from 1 at every start)" },
    },
    required: ["trade_id"],
    additionalProperties: false,
  },
  run_script_backtest: {
    type: "object",
    properties: {
      source: { type: "string", description: "the KERF Script (docs/kerf-script.md)" },
      coin: { type: "string" },
      interval: { type: "string", enum: ["1m", "5m", "15m", "30m", "1h", "4h", "1d"], default: "15m" },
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
  propose_order: {
    type: "object",
    properties: {
      coin: { type: "string", description: "the market as Hyperliquid names it: BTC, ETH, HYPE, xyz:NVDA, kPEPE, HYPE/USDC" },
      side: { type: "string", enum: ["buy", "sell"], description: "for chase_exit the closing side: sell closes a long, buy closes a short" },
      size_usd: { type: "number", exclusiveMinimum: 0, description: "notional in USD, at least 10 and within the desk's limit per proposal; for chase_exit the part of the position to close (capped to the position, and not held to the dollar limits)" },
      method: { type: "string", enum: ["smart_maker", "limit", "chase_exit"], default: "smart_maker" },
      limit_price: { type: "number", exclusiveMinimum: 0, description: "only for method limit: the price of the post-only order (it must not cross the book)" },
      stop_price: { type: "number", exclusiveMinimum: 0, description: "only for method smart_maker on a perp: an exchange stop for what it fills" },
      urgency: { type: "string", enum: ["passive", "normal", "urgent"], default: "passive", description: "only for method smart_maker: passive rests until it is filled or cancelled and never takes; normal works up to 60 s, urgent up to 15 s, then what is left is taken through the spread at the taker fee" },
      reason: { type: "string", maxLength: 280, description: "why, in plain words: the person reads it before confirming" },
      ttl_seconds: { type: "integer", minimum: 5, maximum: 300, description: "how long the proposal waits for a person; left out: the desk's default" },
    },
    required: ["coin", "side", "size_usd"],
    additionalProperties: false,
  },
  get_agent_scorecard: {
    type: "object",
    properties: {
      range: { type: "string", enum: ["session", "24h", "7d", "all"], default: "7d", description: "the proposals made in this desk's session, the last 24 hours, 7 days, or all the desk still holds (the last 300 finished)" },
      mode: { type: "string", enum: ["paper", "live"], description: "default: the mode this desk runs in; PAPER and LIVE are never added together" },
    },
    additionalProperties: false,
  },
  propose_theme: {
    type: "object",
    properties: {
      theme: {
        type: "object",
        description: "the theme, as the theme file holds it (see the tool's description); only these keys",
        properties: {
          name: { type: "string", maxLength: 60 },
          author: { type: "string", maxLength: 60 },
          colors: { type: "object", description: "interface colours by token name, \"#rrggbb\"", additionalProperties: { type: "string", pattern: "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$" }, maxProperties: 128 },
          chart: { type: "object", description: "chart colours by name, \"#rrggbb\"", additionalProperties: { type: "string", pattern: "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$" }, maxProperties: 128 },
          fonts: { type: "object", additionalProperties: false, properties: { numbers: { type: "object" }, labels: { type: "object" }, headings: { type: "object" } } },
          shape: { type: "object", additionalProperties: false, properties: { radius_card_px: { type: "number", minimum: 0, maximum: 16 }, radius_control_px: { type: "number", minimum: 0, maximum: 16 }, gap_px: { type: "number", minimum: 0, maximum: 16 } } },
          borders: { type: "object", additionalProperties: false, properties: { width_px: { type: "number", minimum: 0, maximum: 3 }, color: { type: "string" }, gradient: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 } } },
          panels: { type: "object", additionalProperties: false, properties: { opacity: { type: "number", minimum: 0.5, maximum: 1 } } },
          background: { type: "object", additionalProperties: false, properties: { image: { type: "string", maxLength: 100 }, dim: { type: "number", minimum: 0, maximum: 0.95 }, blur_px: { type: "number", minimum: 0, maximum: 24 } } },
          effects: { type: "object", additionalProperties: false, properties: { animations: { type: "boolean" }, price_flash: { type: "boolean" } } },
        },
        additionalProperties: false,
      },
      reason: { type: "string", maxLength: 280, description: "why, in plain words: the person reads it before deciding" },
      ttl_seconds: { type: "integer", minimum: 5, maximum: 300, description: "how long the proposal waits for a person; left out: the desk's default" },
    },
    required: ["theme"],
    additionalProperties: false,
  },
  propose_layout: {
    type: "object",
    properties: {
      layout: { type: "object", description: "the layout member of one entry of a KERF layouts export file: {\"v\": 2, \"tab\": ..., \"charts\": ..., \"workspace\": ...}; at most 128 KiB", required: ["v"] },
      name: { type: "string", maxLength: 40, description: "a short title for it, plain words; the saved layout is named after you and this title" },
      reason: { type: "string", maxLength: 280, description: "why, in plain words: the person reads it before deciding" },
      ttl_seconds: { type: "integer", minimum: 5, maximum: 300, description: "how long the proposal waits for a person; left out: the desk's default" },
    },
    required: ["layout"],
    additionalProperties: false,
  },
  get_proposals: {
    type: "object",
    properties: {
      id: { type: "string", description: "one proposal of this agent (default: the newest ones)" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    },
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
  /** `propose_order`: the fake agent's queue takes the proposal (throws `<code>: <words>` for a refusal) */
  propose(args: Json, client: string): Json;
  /** `propose_theme` / `propose_layout`: the queue of looks takes the proposal (throws `<code>: <words>` for a refusal) */
  proposeLook(kind: "theme" | "layout", args: Json, client: string): Json;
  /** `get_proposals`: what became of this client's own proposals */
  proposals(args: Json, client: string): Json;
  /** `get_agent_scorecard`: this client's own row of the Agent Scorecard */
  scorecard(args: Json, client: string): Json;
  rules(): { count: number; paused: boolean };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_AUDIT = 200;
const MAX_ARGS = 300;
/** What a client calls itself is bounded to this many characters (the core's CLIENT_MAX_CHARS). */
const CLIENT_MAX_CHARS = 40;
/** The name of a request that carries no session id: it is nobody else's (the core's NO_SESSION_NAME). */
export const NO_SESSION_NAME = "unknown (no session)";
/** The header MCP's Streamable HTTP transport names for the session id. */
export const SESSION_HEADER = "mcp-session-id";
/** Sessions kept at most, and how long one may stay unused (the core's SESSIONS_KEPT and SESSION_IDLE_MS). */
const SESSIONS_KEPT = 64;
const SESSION_IDLE_MS = 6 * 3_600_000;

/** The text of a client, made safe to show (the core's `clean_text`): white space made one space, control and invisible characters dropped, at most 40 characters. */
export function cleanText(text: string): string {
  const kept = Array.from(text.replace(/\s+/g, " ").trim()).filter((c) => !/[\p{Cc}\p{Cf}]/u.test(c));
  return (kept.length > CLIENT_MAX_CHARS ? [...kept.slice(0, CLIENT_MAX_CHARS - 1), "…"] : kept).join("");
}

/** What a client calls itself, as the desk keeps it: cleaned and bounded, `unknown` when nothing is left. */
export function cleanClientName(name: string): string {
  return cleanText(name) || "unknown";
}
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
  /** "May propose themes and layouts" */
  private proposeLook = true;
  /** session id -> the name its client gave and when it was last used */
  private sessions = new Map<string, { name: string; last_ms: number }>();
  private sessionCount = 0;
  private refuse: (message: string) => never;
  private host: McpHost | null;
  private audit: McpAudit[] = [];
  private clients: McpClient[] = [];

  constructor(refuse: (message: string) => never, host: McpHost | null = null) {
    this.refuse = refuse;
    this.host = host;
  }

  /** An agent may propose (Read-only is off): the kill switches hold the proposal bus the way they hold the API. */
  get agentsMayPropose(): boolean {
    return !this.readOnly;
  }

  /** Tests: every session was last used `byMs` earlier than it was. */
  ageSessions(byMs: number): void {
    for (const session of this.sessions.values()) session.last_ms -= byMs;
  }

  private openSession(name: string, now: number): { id: string; name: string } {
    const clean = cleanClientName(name);
    for (const [id, session] of this.sessions) if (now - session.last_ms > SESSION_IDLE_MS) this.sessions.delete(id);
    while (this.sessions.size >= SESSIONS_KEPT) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].last_ms - b[1].last_ms)[0];
      this.sessions.delete(oldest[0]);
    }
    this.sessionCount += 1;
    const id = (0x5e55_10f0 + this.sessionCount * 0x9e3779b1 >>> 0).toString(16).padStart(8, "0").repeat(4);
    this.sessions.set(id, { name: clean, last_ms: now });
    return { id, name: clean };
  }

  /** The name of the session `id` names, which is thereby used now; null when the desk does not know it (expired, evicted, or never made). */
  private sessionName(id: string, now: number): string | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (now - session.last_ms > SESSION_IDLE_MS) {
      this.sessions.delete(id);
      return null;
    }
    session.last_ms = now;
    return session.name;
  }

  /** A row the desk wrote for what became of a proposal (`proposal/<event>`): it is in the list Setup shows, as the real core's rows are. */
  record(row: McpAudit): void {
    this.audit.unshift(row);
    if (this.audit.length > MAX_AUDIT) this.audit.length = MAX_AUDIT;
  }

  /** The tools the simulated server offers: the five readers, and the backtest and the two proposal tools once read-only is off. */
  private offered(): { name: string; title: string; description: string; backtest: boolean; creates: boolean }[] {
    return SANDBOX_TOOLS.filter((tool) => ((tool.name !== "run_script_backtest" && !PROPOSAL_TOOLS.includes(tool.name)) || !this.readOnly) && (!LOOK_TOOLS.includes(tool.name) || this.proposeLook)).map((tool) => ({ ...tool, backtest: tool.name === "run_script_backtest", creates: CREATING_TOOLS.includes(tool.name) }));
  }

  view(): McpView {
    return {
      enabled: false,
      read_only: this.readOnly,
      propose_look: this.proposeLook,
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
    if (typeof body.propose_look === "boolean") this.proposeLook = body.propose_look;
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
   *
   * A client's name belongs to its session: `initialize` answers with a session id (the `Mcp-Session-Id` header of the real transport; here
   * `session` of the answer), later requests pass it back as `session` and are attributed to the name that session gave. An id the desk does not
   * know answers 404 (the client initializes again); a request with no id is served under the name "unknown (no session)", never another agent's.
   */
  rpc(message: unknown, session: string | null = null): { status: number; body: unknown; session?: string } {
    const host = this.host;
    const started = performance.now();
    const msg = typeof message === "object" && message !== null && !Array.isArray(message) ? (message as Json) : null;
    if (!msg) return { status: 400, body: this.error(null, INVALID_REQUEST, Array.isArray(message) ? "batches are not supported: send one message at a time" : "not JSON") };
    if (typeof msg.method !== "string") return { status: 202, body: null };
    if (msg.jsonrpc !== "2.0") return { status: 400, body: this.error(msg.id ?? null, INVALID_REQUEST, 'jsonrpc must be "2.0"') };
    const now = host ? host.now() : Date.now();
    let client = NO_SESSION_NAME;
    if (msg.method !== "initialize" && session !== null && session !== "") {
      const known = this.sessionName(session, now);
      if (known === null) return { status: 404, body: this.error(null, -32001, "no such MCP session: it ended, or this desk started again. Send initialize again, without an Mcp-Session-Id, to open a new one") };
      client = known;
    }
    if (msg.id === undefined || msg.id === null) return { status: 202, body: null };
    const id = msg.id;
    const params = (typeof msg.params === "object" && msg.params !== null ? msg.params : {}) as Json;
    let body: Json;
    let tool: string | null = null;
    let args = "";
    let failure: string | null = null;
    let opened: string | undefined;
    switch (msg.method) {
      case "initialize": {
        const info = (typeof params.clientInfo === "object" && params.clientInfo !== null ? params.clientInfo : {}) as Json;
        const made = this.openSession(typeof info.name === "string" ? info.name : "unknown", now);
        client = made.name;
        opened = made.id;
        this.remember(made.name, typeof info.version === "string" ? cleanText(info.version) : "");
        body = this.result(id, {
          protocolVersion: ["2025-06-18", "2025-03-26", "2024-11-05"].includes(String(params.protocolVersion)) ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "kerf", title: "KERF desk (an agent proposes, a person confirms, simulated)", version: SANDBOX_VERSION },
          instructions: "This is the browser sandbox's simulator of KERF's MCP server: the tools answer from a simulated market. No tool places, changes or cancels an order: propose_order only puts a proposal in the desk's queue, and a person confirms or rejects it.",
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
            annotations: { title: t.title, readOnlyHint: !t.creates, destructiveHint: false, idempotentHint: !t.backtest && !t.creates, openWorldHint: false },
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
          failure = LOOK_TOOLS.includes(name) ? (this.readOnly ? "switch read-only off in Setup -> MCP to let an agent propose a theme or a layout (a person still applies each one at the desk)" : "switch \"May propose themes and layouts\" on in Setup -> MCP to let an agent propose a theme or a layout (a person still applies each one at the desk)") : PROPOSAL_TOOLS.includes(name) ? "switch read-only off in Setup -> MCP to let an agent propose orders (a person still confirms each one at the desk)" : this.readOnly ? "switch read-only off in Setup -> MCP to offer backtests" : "start the desk with --mcp-allow-backtest to offer backtests";
          body = this.error(id, INVALID_PARAMS, failure);
        } else if (typeof given !== "object" || given === null || Array.isArray(given)) {
          failure = "arguments must be an object";
          body = this.error(id, INVALID_PARAMS, failure);
        } else if (!host) {
          failure = "the simulated desk is not there";
          body = this.error(id, INVALID_PARAMS, failure);
        } else {
          try {
            const value = this.call(host, name, given as Json, client);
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
      this.touch(client);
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
    return { status: 200, body, ...(opened === undefined ? {} : { session: opened }) };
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

  private touch(name: string) {
    const seen = this.clients.find((client) => client.name === name && client.transport === "http");
    if (seen) seen.last_ms = this.host?.now() ?? Date.now();
  }

  // the tools

  private call(host: McpHost, name: string, args: Json, client: string): unknown {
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
      case "estimate_cost": {
        only(["coin", "is_buy", "usd", "method", "px", "urgency", "twap_s"]);
        const c = coin(true) as string;
        if (typeof args.is_buy !== "boolean") throw new Error("is_buy is true or false");
        const usd = num("usd", 0, true);
        if (usd === null) throw new Error("usd is the order's dollar amount");
        if (args.method !== undefined && args.method !== null && !["taker", "limit", "algo"].includes(String(args.method))) throw new Error("method is taker, limit or algo");
        const px = num("px", 0, true);
        if (args.urgency !== undefined && args.urgency !== null && !["passive", "normal", "urgent", "now"].includes(String(args.urgency))) throw new Error("urgency is passive, normal, urgent or now");
        const twapS = num("twap_s", 0, true);
        return host.ask("/api/cost/estimate", { coin: c, is_buy: args.is_buy, usd, ...(args.urgency == null ? {} : { urgency: args.urgency }), ...(twapS === null ? {} : { twap_s: twapS }), ...(args.method == null ? {} : { method: args.method }), ...(px === null ? {} : { limit_px: px }) }) as Json;
      }
      case "explain_fill": {
        only(["trade_id", "coin"]);
        const tid = args.trade_id;
        if (typeof tid !== "number" || !Number.isInteger(tid) || tid < 0) throw new Error("trade_id is the fill's trade id (a whole number)");
        const c = coin(false);
        return host.read(`/api/cost/fill?tid=${tid}${c ? `&coin=${encodeURIComponent(c)}` : ""}`) as Json;
      }
      case "propose_order": {
        only(["coin", "side", "size_usd", "method", "limit_price", "stop_price", "urgency", "reason", "ttl_seconds"]);
        coin(true);
        if (args.side !== "buy" && args.side !== "sell") throw new Error("side is buy or sell");
        if (num("size_usd", 0, true) === null) throw new Error("size_usd is required");
        if (args.method !== undefined && args.method !== null && !["smart_maker", "limit", "chase_exit"].includes(String(args.method))) throw new Error("method is smart_maker, limit or chase_exit");
        num("limit_price", 0, true);
        num("stop_price", 0, true);
        if (args.urgency !== undefined && args.urgency !== null && !["passive", "normal", "urgent"].includes(String(args.urgency))) throw new Error("urgency is passive, normal or urgent");
        if (args.reason !== undefined && args.reason !== null && typeof args.reason !== "string") throw new Error("reason is a text");
        if (args.ttl_seconds !== undefined && args.ttl_seconds !== null) int("ttl_seconds", 5, 300, 45);
        return host.propose(args, client);
      }
      case "propose_theme": {
        only(["theme", "reason", "ttl_seconds"]);
        if (!isObject(args.theme)) throw new Error("theme is an object, shaped as the theme file holds it");
        if (args.reason !== undefined && args.reason !== null && typeof args.reason !== "string") throw new Error("reason is a text");
        if (args.ttl_seconds !== undefined && args.ttl_seconds !== null) int("ttl_seconds", 5, 300, 45);
        return host.proposeLook("theme", args, client);
      }
      case "propose_layout": {
        only(["layout", "name", "reason", "ttl_seconds"]);
        if (!isObject(args.layout)) throw new Error("layout is an object, shaped as the layouts export file holds it");
        if (args.reason !== undefined && args.reason !== null && typeof args.reason !== "string") throw new Error("reason is a text");
        if (args.name !== undefined && args.name !== null && (typeof args.name !== "string" || args.name.length > 400)) throw new Error("name is a short text: the title of the layout");
        if (args.ttl_seconds !== undefined && args.ttl_seconds !== null) int("ttl_seconds", 5, 300, 45);
        return host.proposeLook("layout", args, client);
      }
      case "get_proposals": {
        only(["id", "limit"]);
        if (args.id !== undefined && args.id !== null && (typeof args.id !== "string" || args.id.trim() === "" || args.id.length > 40)) throw new Error("id is a proposal id such as pr-1a2b3c4d");
        int("limit", 1, 50, 10);
        return host.proposals(args, client);
      }
      case "get_agent_scorecard": {
        only(["range", "mode"]);
        return host.scorecard(args, client);
      }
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
    if (typeof interval !== "string" || !["1m", "5m", "15m", "30m", "1h", "4h", "1d"].includes(interval)) throw new Error(`interval is 1m, 5m, 15m, 30m, 1h, 4h or 1d, not ${String(interval)}`);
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
  return text.length <= MAX_ARGS ? text : `${text.slice(0, MAX_ARGS)}…`;
}
