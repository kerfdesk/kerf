// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The rule matrix on the sandbox's simulated core: the same routes and shapes as the desk's
// (`GET /api/rules`, save, remove, pause, enable, and the `{"t": "rules"}` push), the rules judged on
// the simulated market's own order flow, X-Ray rows and book. The checks and the words of a refusal
// follow the core's (crates/hl-engines/src/rules.rs). A rule's order actions go to the sandbox's paper
// desk, like every order of the sandbox.

import { DEFAULT_LIMITS, MAX_COOLDOWN_S, MAX_FIRES_PER_HOUR, MAX_KEYWORDS, MAX_MOVE_BPS, MAX_MOVE_WINDOW_MS, MAX_NOTIONAL_USD, MAX_PAUSE_S, MIN_MOVE_BPS, MIN_MOVE_WINDOW_MS, MIN_NOTIONAL_USD, MIN_PAUSE_S, MIN_WHALE_USD, TRIGGER_SPECS, ACTION_SPECS, WHALE_INTENTS, countsNotional } from "../rules.ts";
import type { AntiSnipeView, Fire, FireAction, MakerScope, NewsItem, Rule, RuleAction, RuleStatus, RuleTrigger, RulesView, RuleView, ShieldView } from "../types";
import { FEEDS, RefBoard, moved, signed as signedMove } from "./refMove.ts";
import { SimLeaders, shieldView, touchesExchange } from "./shield.ts";

type Json = Record<string, unknown>;

/** What a rule reads of its market, now. */
export interface RuleReadings {
  mid: number | null;
  obi: number | null;
  vpin: number | null;
  /** whether X-Ray reads the market (its prints and its liquidation zones are known) */
  xray: boolean;
  /** the smallest print X-Ray keeps, USD */
  prints_from: number;
  /** when each side last absorbed flow, ms; null: not lately */
  absorbed: { bid: number | null; ask: number | null };
  /** X-Ray rows of the market */
  prints: { buy: boolean; usd: number; intent: string | null; at_ms: number }[];
  zones: { longs: boolean; usd: number; distance_bps: number }[];
  funding_bps_h: number | null;
  spread_bps: number | null;
  /** signed size of the position; 0 when flat */
  position: number;
  upnl: number | null;
}

/** What became of an action, in the words of the log. */
interface Done {
  ok: boolean;
  detail: string;
}

export interface RulesHost {
  now(): number;
  has(coin: string): boolean;
  readings(coin: string): RuleReadings | null;
  /** the desk trades for real: the sandbox never does */
  live(): boolean;
  refuse(message: string): never;
  /** raises an alert on the desk */
  alert(level: "info" | "critical", coin: string, text: string): void;
  /** the paper desk's own routes; a refusal comes back as the reason */
  smartMaker(coin: string, action: Extract<RuleAction, { kind: "smart_maker" }>): { ok: boolean; detail: string };
  closePosition(coin: string, action: Extract<RuleAction, { kind: "close_position" }>): Done & { over?: () => Done | null };
  cancelOrders(coin: string): { ok: boolean; detail: string };
  /** the news of the desk: items newest first */
  news(): readonly NewsItem[];
  /** the read-only market feeds are on (the switch of Setup, Feeds & MCP) */
  feedsOn(): boolean;
  /** the mid of a leading market as the sandbox quotes it on every venue (made up from the simulated market) */
  leaderMid(coin: string): number | null;
  /** `cancel_makers`: the resting makers of the scope are pulled and held a moment */
  cancelMakers(scope: MakerScope, ruleCoin: string, leaders: readonly string[], by: string): { ok: boolean; detail: string };
  /** `pause_smart_maker`: every Smart Maker is held for that long */
  pauseMaker(seconds: number, by: string): { ok: boolean; detail: string };
  /** the hold in force, for the view */
  hold(): AntiSnipeView;
}

interface Stored {
  rule: Rule & { id: string };
  /** the combined condition at the last step; null: no data */
  now: boolean | null;
  lastFired: number | null;
  /** when each fire happened */
  fires: number[];
  /** what each fire sent, USD */
  sent: { t: number; usd: number }[];
  truth: (boolean | null)[];
  readings: string[];
  /** why a condition that turned true did not fire */
  held: string | null;
}

const HOUR_MS = 3_600_000;
const LOG_KEEP = 100;
const PUSH_GAP_MS = 500;
const ABSORPTION_WINDOW_MS = 5_000;
const PRINT_WINDOW_MS = 10_000;
const MAX_RULES = DEFAULT_LIMITS.rules;
const MAX_RULE_COINS = DEFAULT_LIMITS.coins;
const MAX_LEADER_COINS = 3;
const NEEDS_FEEDS = "needs Read-Only Market Feeds";
const VENUE_NAME = { binance: "Binance", coinbase: "Coinbase", bybit: "Bybit", okx: "OKX", any: "any venue" } as const;

const money = (value: number): string => {
  const a = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(0)}k`;
  return `${sign}$${a.toFixed(0)}`;
};

/** Why a market has no counterpart on the venues, or null: the words of the core (`no_reference_reason`). */
export function leaderProblem(coin: string): string | null {
  if (/^k?[A-Z0-9]+$/.test(coin) && !/^k$/.test(coin)) return null;
  if (coin.includes(":")) return "a HIP-3 market: no counterpart on Binance or Coinbase";
  if (coin.includes("@") || coin.includes("/")) return "a Hyperliquid spot pair: no counterpart on Binance or Coinbase";
  return "no reference symbol for this name";
}

const minutesOf = (text: string): number | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  return h < 24 && m < 60 && text.trim().length <= 5 ? h * 60 + m : null;
};

const INTENT_LABEL: Record<string, string> = {
  open_long: "opens a long",
  add_long: "adds to a long",
  close_long: "closes a long",
  open_short: "opens a short",
  add_short: "adds to a short",
  close_short: "closes a short",
  flip: "flips",
  liquidation: "liquidation",
};

/** Whether `now` (ms) is inside the window of two HH:MM times, UTC; a window may wrap midnight. */
export function inWindow(nowMs: number, from: string, to: string): boolean {
  const a = minutesOf(from) ?? 0;
  const b = minutesOf(to) ?? 0;
  const minute = Math.floor(nowMs / 60_000) % 1_440;
  return a < b ? minute >= a && minute < b : minute >= a || minute < b;
}

/** Whether a headline counts for a rule: a keyword in it (any case), and an item that names its markets names this one. */
export function newsMatches(keywords: readonly string[], coin: string, headline: string, coins: readonly string[]): boolean {
  const text = headline.toLowerCase();
  return (coins.length === 0 || coins.some((c) => c.toLowerCase() === coin.toLowerCase())) && keywords.some((word) => word.trim() !== "" && text.includes(word.trim().toLowerCase()));
}

const signed = (value: number, digits: number): string => `${value >= 0 ? "+" : "-"}${Math.abs(value).toFixed(digits)}`;

/** One trigger judged: whether it is true now (null: no data) and the reading it looked at, in the core's words. */
export function judge(trigger: RuleTrigger, f: RuleReadings | null, now: number, news: readonly NewsItem[], coin: string, newsAllowed: boolean, refs: RefBoard = new RefBoard()): { truth: boolean | null; reading: string } {
  // a leading market is read from the feeds, whatever is known of the rule's own market
  if (trigger.kind === "reference_move") {
    if (!refs.allowed) return { truth: null, reading: NEEDS_FEEDS };
    const best = refs.best(trigger.venue, trigger.coin, trigger.direction, now, trigger.window_ms);
    if (!best) return { truth: null, reading: `${trigger.coin} on ${VENUE_NAME[trigger.venue]}: no quote yet` };
    return { truth: moved(best.reading, trigger.direction) + 1e-9 >= trigger.bps, reading: `${trigger.coin} ${VENUE_NAME[best.venue]} ${signedMove(best.reading, trigger.direction) >= 0 ? "+" : "-"}${Math.abs(signedMove(best.reading, trigger.direction)).toFixed(1)} bps in ${trigger.window_ms} ms` };
  }
  if (!f) return { truth: null, reading: "no data for this market yet" };
  const num = (value: number | null, name: string, digits: number) => (value === null ? `${name} -` : `${name} ${value.toFixed(digits)}`);
  switch (trigger.kind) {
    case "price_above":
      return { truth: f.mid === null ? null : f.mid > trigger.px, reading: num(f.mid, "mid", 2) };
    case "price_below":
      return { truth: f.mid === null ? null : f.mid < trigger.px, reading: num(f.mid, "mid", 2) };
    case "obi_above":
      return { truth: f.obi === null ? null : f.obi > trigger.value, reading: f.obi === null ? "OBI -" : `OBI ${signed(f.obi, 2)}` };
    case "obi_below":
      return { truth: f.obi === null ? null : f.obi < trigger.value, reading: f.obi === null ? "OBI -" : `OBI ${signed(f.obi, 2)}` };
    case "vpin_above":
      return { truth: f.vpin === null ? null : f.vpin >= trigger.value, reading: f.vpin === null ? "VPIN has no value yet" : `VPIN ${f.vpin.toFixed(2)}` };
    case "absorption": {
      const recent = (t: number | null) => t !== null && now - t <= ABSORPTION_WINDOW_MS;
      const bid = recent(f.absorbed.bid);
      const ask = recent(f.absorbed.ask);
      const hit = trigger.side === "bid" ? bid : trigger.side === "ask" ? ask : bid || ask;
      const reading = bid && ask ? "absorption at the bid and the ask" : bid ? "absorption at the bid" : ask ? "absorption at the ask" : "no absorption";
      return { truth: f.mid === null ? null : hit, reading };
    }
    case "whale_print": {
      if (!f.xray) return { truth: null, reading: "X-Ray does not read this market" };
      const rows = f.prints
        .filter((p) => now - p.at_ms <= PRINT_WINDOW_MS && p.usd >= trigger.min_usd)
        .filter((p) => trigger.side === "any" || (trigger.side === "buy") === p.buy)
        .filter((p) => trigger.intents.length === 0 || (p.intent !== null && trigger.intents.includes(p.intent)));
      if (rows.length === 0) return { truth: false, reading: trigger.min_usd < f.prints_from ? `no print; X-Ray keeps prints from ${money(f.prints_from)}` : "no print" };
      const best = rows.reduce((a, b) => (a.usd >= b.usd ? a : b));
      return { truth: true, reading: `${best.buy ? "buy" : "sell"} ${money(best.usd)}${best.intent ? ` ${INTENT_LABEL[best.intent] ?? best.intent}` : ""}` };
    }
    case "magnet_near": {
      if (!f.xray) return { truth: null, reading: "X-Ray does not read this market" };
      const near = f.zones
        .filter((z) => z.usd >= trigger.min_usd && Math.abs(z.distance_bps) <= trigger.within_bps)
        .filter((z) => trigger.side === "any" || (trigger.side === "longs") === z.longs)
        .sort((a, b) => Math.abs(a.distance_bps) - Math.abs(b.distance_bps))[0];
      return near ? { truth: true, reading: `${near.longs ? "longs" : "shorts"} ${money(near.usd)} at ${signed(near.distance_bps, 0)} bps` } : { truth: false, reading: "no zone near" };
    }
    case "funding_above":
      return { truth: f.funding_bps_h === null ? null : f.funding_bps_h > trigger.bps_per_hour, reading: num(f.funding_bps_h, "funding bps/h", 3) };
    case "funding_below":
      return { truth: f.funding_bps_h === null ? null : f.funding_bps_h < trigger.bps_per_hour, reading: num(f.funding_bps_h, "funding bps/h", 3) };
    case "spread_below":
      return { truth: f.spread_bps === null ? null : f.spread_bps < trigger.bps, reading: num(f.spread_bps, "spread bps", 2) };
    case "pnl_above":
    case "pnl_below": {
      if (f.position === 0) return { truth: false, reading: "flat" };
      if (f.upnl === null) return { truth: null, reading: "no P&L yet" };
      return { truth: trigger.kind === "pnl_above" ? f.upnl > trigger.usd : f.upnl < trigger.usd, reading: `P&L ${money(f.upnl)}` };
    }
    case "position": {
      const state = f.position > 0 ? "long" : f.position < 0 ? "short" : "flat";
      return { truth: state === trigger.state, reading: state };
    }
    case "time_between": {
      const minute = Math.floor(now / 60_000) % 1_440;
      return { truth: inWindow(now, trigger.from, trigger.to), reading: `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")} UTC` };
    }
    case "news": {
      if (!newsAllowed) return { truth: null, reading: "news needs the read-only market feeds" };
      const hit = news.find((item) => now - item.t_ms <= trigger.window_s * 1000 && newsMatches(trigger.keywords, coin, item.headline, item.coins));
      return hit ? { truth: true, reading: `news: ${hit.headline.slice(0, 60)}` } : { truth: false, reading: "no news" };
    }
  }
}

/** The combined condition: ALL needs every trigger true, ANY needs one; a trigger with no data leaves it unknown unless another decides. */
export function combine(match: "all" | "any", truth: readonly (boolean | null)[]): boolean | null {
  if (match === "all") return truth.includes(false) ? false : truth.includes(null) ? null : true;
  return truth.includes(true) ? true : truth.includes(null) ? null : false;
}

const finiteIn = (value: unknown, lo: number, hi: number): value is number => typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi;

export class SimRules {
  private rules: Stored[] = [];
  private nextId = 1;
  private paused = false;
  private pausedReason: string | null = null;
  /** what paused the rule book, for the Shield: "CANCEL ALL", "FLATTEN ALL", "the person", "rule <name>"; null while it is not paused */
  private pausedBy: string | null = null;
  /** the quotes the leading markets delivered, for `rules.leaders.quotes` */
  private quotes = 0;
  private log: Fire[] = [];
  /** the closes by a Smart Maker whose end the log does not have yet */
  private closes: { action: FireAction; over: () => Done | null }[] = [];
  private lastPush = -Infinity;
  private lastKey = "";
  private host: RulesHost;
  /** the sandbox's news and pulse are simulated and on */
  newsAllowed = true;
  /** the leading markets of the read-only feeds: quotes made up from the simulated market while the switch is on */
  readonly refs = new RefBoard();
  /** how each simulated leader feed is connected (the host, the time its quotes are judged by, the fallback stream, a feed that is down) */
  readonly leaders = new SimLeaders();

  constructor(host: RulesHost) {
    this.host = host;
  }

  // the core's own validation: one refusal, in the core's words

  private check(body: Json): Rule {
    const refuse = (message: string): never => this.host.refuse(message);
    const raw = body.rule;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("missing field `rule`");
    const r = raw as Json;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    if (name === "" || Array.from(name).length > 48) refuse("a rule needs a name of 1 to 48 characters");
    const coin = typeof r.coin === "string" ? r.coin.trim() : "";
    if (coin === "" || coin.length > 40) refuse("a rule watches one market");
    if (!this.host.has(coin)) refuse(`there is no market ${coin}`);
    const match = r.match === "any" ? "any" : r.match === "all" || r.match === undefined ? "all" : refuse(`unknown variant ${JSON.stringify(r.match)}, expected \`all\` or \`any\``);
    const triggers = Array.isArray(r.triggers) ? r.triggers : [];
    // a leading market has to have a counterpart on the venues: the desk asks before it checks the rest
    for (const trigger of triggers) {
      const named = (trigger as Json | null)?.kind === "reference_move" ? String((trigger as Json).coin ?? "") : "";
      const why = named === "" ? null : leaderProblem(named);
      if (why) refuse(`${named} cannot lead a rule: ${why}`);
    }
    if (triggers.length < 1 || triggers.length > DEFAULT_LIMITS.triggers) refuse(`a rule has 1 to ${DEFAULT_LIMITS.triggers} triggers`);
    const actions = Array.isArray(r.actions) ? r.actions : [];
    if (actions.length < 1 || actions.length > DEFAULT_LIMITS.actions) refuse(`a rule has 1 to ${DEFAULT_LIMITS.actions} actions`);
    const cooldown = r.cooldown_s === undefined ? 60 : Number(r.cooldown_s);
    if (!(Number.isInteger(cooldown) && cooldown >= 0)) refuse("invalid value for `cooldown_s`: a whole number of seconds");
    if (cooldown > MAX_COOLDOWN_S) refuse("the cooldown is at most 86,400 s (a day)");
    const fires = r.max_fires_per_hour === undefined ? 4 : Number(r.max_fires_per_hour);
    if (!Number.isInteger(fires) || fires < 1 || fires > MAX_FIRES_PER_HOUR) refuse(`a rule fires 1 to ${MAX_FIRES_PER_HOUR} times an hour`);
    const rule: Rule = {
      ...(typeof r.id === "string" && r.id ? { id: r.id } : {}),
      name,
      enabled: r.enabled !== false,
      coin,
      match,
      triggers: triggers.map((trigger) => this.checkTrigger(trigger)),
      actions: actions.map((action) => this.checkAction(action)),
      cooldown_s: cooldown,
      max_fires_per_hour: fires,
      max_notional_usd: r.max_notional_usd === null || r.max_notional_usd === undefined ? null : Number(r.max_notional_usd),
      live: r.live === true,
    };
    if (countsNotional(rule.actions)) {
      if (rule.max_notional_usd === null) refuse("a rule that places orders needs Max notional: the most it may send in an hour");
      if (!finiteIn(rule.max_notional_usd, MIN_NOTIONAL_USD, MAX_NOTIONAL_USD)) refuse("Max notional is $10 to $1,000,000 an hour");
      const perFire = rule.actions.reduce((sum, action) => sum + (action.kind === "smart_maker" ? action.usd : 0), 0);
      if (perFire > (rule.max_notional_usd ?? 0)) refuse(`one fire sends $${perFire.toFixed(0)}, more than Max notional $${(rule.max_notional_usd ?? 0).toFixed(0)}`);
    } else if (rule.max_notional_usd !== null && !finiteIn(rule.max_notional_usd, 0, MAX_NOTIONAL_USD)) refuse("Max notional is $10 to $1,000,000 an hour");
    return rule;
  }

  private checkTrigger(raw: unknown): RuleTrigger {
    const refuse = (message: string): never => this.host.refuse(message);
    if (typeof raw !== "object" || raw === null) return refuse("a trigger is an object with a `kind`");
    const t = raw as Json;
    const kind = String(t.kind);
    if (!(kind in TRIGGER_SPECS)) return refuse(`unknown variant \`${kind}\``);
    const value = (key: string) => (typeof t[key] === "number" ? (t[key] as number) : NaN);
    const choice = <T extends string>(key: string, allowed: readonly T[]): T => (allowed.includes(String(t[key]) as T) ? (String(t[key]) as T) : refuse(`unknown variant ${JSON.stringify(t[key])}, expected one of ${allowed.map((a) => `\`${a}\``).join(", ")}`));
    switch (kind) {
      case "price_above":
      case "price_below":
        if (!(value("px") > 0 && Number.isFinite(value("px")))) refuse("a price trigger needs a price above 0");
        return { kind, px: value("px") } as RuleTrigger;
      case "obi_above":
      case "obi_below":
        if (!finiteIn(t.value, -1, 1)) refuse("the book imbalance is -1 to 1");
        return { kind, value: t.value } as RuleTrigger;
      case "vpin_above":
        if (!finiteIn(t.value, 0, 1)) refuse("VPIN is 0 to 1");
        return { kind, value: t.value as number };
      case "absorption":
        return { kind, side: choice("side", ["bid", "ask", "any"] as const) };
      case "whale_print": {
        if (!finiteIn(t.min_usd, MIN_WHALE_USD, 1e10)) refuse("a large print is $10,000 or more");
        const intents = Array.isArray(t.intents) ? t.intents.map(String) : [];
        for (const intent of intents) if (!WHALE_INTENTS.includes(intent as (typeof WHALE_INTENTS)[number])) refuse(`unknown variant \`${intent}\``);
        return { kind, min_usd: t.min_usd as number, side: choice("side", ["buy", "sell", "any"] as const), intents };
      }
      case "magnet_near":
        if (!finiteIn(t.within_bps, 1, 2500)) refuse("a liquidation zone is looked for within 1 to 2,500 bps");
        if (!finiteIn(t.min_usd, 0, 1e12)) refuse("the zone's size is $0 or more");
        return { kind, within_bps: t.within_bps as number, min_usd: t.min_usd as number, side: choice("side", ["longs", "shorts", "any"] as const) };
      case "funding_above":
      case "funding_below":
        if (!finiteIn(t.bps_per_hour, -10_000, 10_000)) refuse("funding is given in bps per hour");
        return { kind, bps_per_hour: t.bps_per_hour } as RuleTrigger;
      case "spread_below":
        if (!(finiteIn(t.bps, 0, 10_000) && (t.bps as number) > 0)) refuse("the spread is above 0 bps");
        return { kind, bps: t.bps as number };
      case "pnl_above":
      case "pnl_below":
        if (!finiteIn(t.usd, -Infinity, Infinity)) refuse("the P&L is a dollar amount");
        return { kind, usd: t.usd } as RuleTrigger;
      case "position":
        return { kind, state: choice("state", ["flat", "long", "short"] as const) };
      case "time_between": {
        const a = typeof t.from === "string" ? minutesOf(t.from) : null;
        const b = typeof t.to === "string" ? minutesOf(t.to) : null;
        if (a === null || b === null) refuse("times are HH:MM (UTC)");
        if (a === b) refuse("the window needs two different times");
        return { kind, from: t.from as string, to: t.to as string };
      }
      case "reference_move": {
        const venue = choice("venue", ["binance", "coinbase", "bybit", "okx", "any"] as const);
        const leader = typeof t.coin === "string" ? t.coin.trim() : "";
        if (!/^[A-Za-z0-9]{1,20}$/.test(leader)) refuse("the leading market is a name like BTC, ETH or kPEPE");
        if (!finiteIn(t.bps, MIN_MOVE_BPS, MAX_MOVE_BPS)) refuse("a move is 1 to 2,000 bps");
        if (!(typeof t.window_ms === "number" && Number.isInteger(t.window_ms) && t.window_ms >= MIN_MOVE_WINDOW_MS && t.window_ms <= MAX_MOVE_WINDOW_MS)) refuse("a move is judged over 100 ms to 30 s");
        return { kind, venue, coin: leader, bps: t.bps as number, window_ms: t.window_ms as number, direction: choice("direction", ["up", "down", "either"] as const) };
      }
      default: {
        // news
        const keywords = Array.isArray(t.keywords) ? t.keywords.map((word) => String(word)) : [];
        if (keywords.length < 1 || keywords.length > MAX_KEYWORDS) refuse("news needs 1 to 8 keywords");
        if (keywords.some((word) => word.trim() === "" || Array.from(word).length > 40)) refuse("a keyword is 1 to 40 characters");
        const windowS = t.window_s === undefined ? 60 : Number(t.window_s);
        if (!(Number.isInteger(windowS) && windowS >= 5 && windowS <= 600)) refuse("news counts for 5 to 600 s");
        if (!this.newsAllowed) refuse("the news trigger needs the read-only market feeds: turn them on in Setup, Feeds & MCP");
        return { kind: "news", keywords: keywords.map((word) => word.trim()), window_s: windowS };
      }
    }
  }

  private checkAction(raw: unknown): RuleAction {
    const refuse = (message: string): never => this.host.refuse(message);
    if (typeof raw !== "object" || raw === null) return refuse("an action is an object with a `kind`");
    const a = raw as Json;
    const kind = String(a.kind);
    if (!(kind in ACTION_SPECS)) return refuse(`unknown variant \`${kind}\``);
    switch (kind) {
      case "alert": {
        const text = typeof a.text === "string" ? a.text.trim() : "";
        if (Array.from(text).length > 120) refuse("an alert's text is at most 120 characters");
        return { kind, text: text || null }; // (left empty: null, as the core answers)
      }
      case "smart_maker": {
        if (!finiteIn(a.usd, MIN_NOTIONAL_USD, MAX_NOTIONAL_USD)) refuse("a Smart Maker order is $10 or more");
        const offset = a.offset_ticks === undefined ? 0 : Number(a.offset_ticks);
        if (!Number.isInteger(offset) || offset < -5 || offset > 20) refuse("the price offset is -5 to 20 ticks");
        const side = a.side === "buy" || a.side === "sell" ? a.side : refuse(`unknown variant ${JSON.stringify(a.side)}, expected \`buy\` or \`sell\``);
        const out: Extract<RuleAction, { kind: "smart_maker" }> = { kind, side, usd: a.usd as number, offset_ticks: offset, stop_pct: null, reduce_only: a.reduce_only === true };
        if (a.stop_pct !== undefined && a.stop_pct !== null) {
          if (!finiteIn(a.stop_pct, 0.1, 50)) refuse("the exchange stop is 0.1% to 50% from the entry");
          out.stop_pct = a.stop_pct as number;
        }
        return out;
      }
      case "close_position":
        if (!finiteIn(a.fraction, 0.01, 1)) refuse("a close takes 1% to 100% of the position");
        return { kind, fraction: a.fraction as number, maker: a.maker === true };
      case "cancel_orders":
        return { kind };
      case "cancel_makers": {
        const scope = a.scope === "alts" || a.scope === "all" || a.scope === "market" ? a.scope : refuse(`unknown variant ${JSON.stringify(a.scope)}, expected one of \`alts\`, \`all\`, \`market\``);
        return { kind, scope };
      }
      case "pause_smart_maker": {
        if (!(typeof a.seconds === "number" && Number.isInteger(a.seconds) && a.seconds >= MIN_PAUSE_S && a.seconds <= MAX_PAUSE_S)) refuse("the Smart Maker is paused for 1 to 300 s");
        return { kind, seconds: a.seconds as number };
      }
      default:
        return { kind: "pause_rules" };
    }
  }

  // the routes

  list(): RulesView {
    return this.view();
  }

  save(body: Json): RulesView {
    const rule = this.check(body);
    const watched = (without: string | null) => new Set(this.rules.filter((s) => s.rule.enabled && s.rule.id !== without).map((s) => s.rule.coin));
    if (rule.id) {
      const known = this.rules.find((stored) => stored.rule.id === rule.id);
      if (!known) return this.host.refuse(`there is no rule ${rule.id}`);
      const coins = watched(rule.id);
      if (rule.enabled) coins.add(rule.coin);
      if (coins.size > MAX_RULE_COINS) this.host.refuse(`enabled rules watch at most ${MAX_RULE_COINS} markets at once`);
      this.checkLeaders(rule, rule.id);
      // a changed rule starts over: its edge, not its limits
      known.rule = { ...rule, id: rule.id };
      known.now = null;
      known.truth = [];
      known.readings = [];
      known.held = null;
    } else {
      if (this.rules.length >= MAX_RULES) this.host.refuse(`at most ${MAX_RULES} rules`);
      const coins = watched(null);
      if (rule.enabled) coins.add(rule.coin);
      if (coins.size > MAX_RULE_COINS) this.host.refuse(`enabled rules watch at most ${MAX_RULE_COINS} markets at once`);
      this.checkLeaders(rule, null);
      const id = `r${this.nextId}`;
      this.nextId += 1;
      this.rules.push({ rule: { ...rule, id }, now: null, lastFired: null, fires: [], sent: [], truth: [], readings: [], held: null });
    }
    this.step();
    return this.view();
  }

  /** Only a few leading markets are followed at a time. */
  private checkLeaders(rule: Rule, without: string | null): void {
    const coins = new Set<string>();
    for (const stored of this.rules) if (stored.rule.enabled && stored.rule.id !== without) for (const trigger of stored.rule.triggers) if (trigger.kind === "reference_move") coins.add(trigger.coin);
    if (rule.enabled) for (const trigger of rule.triggers) if (trigger.kind === "reference_move") coins.add(trigger.coin);
    if (coins.size > MAX_LEADER_COINS) this.host.refuse(`enabled rules follow at most ${MAX_LEADER_COINS} leading markets on other venues`);
  }

  /** The leading markets the enabled rules read, as the keys of the board (`venue|coin`; `any` is every venue). */
  private wanted(): Set<string> {
    const keys = new Set<string>();
    for (const stored of this.rules) {
      if (!stored.rule.enabled) continue;
      for (const trigger of stored.rule.triggers) {
        if (trigger.kind !== "reference_move") continue;
        for (const feed of FEEDS) if (trigger.venue === "any" || trigger.venue === feed) keys.add(`${feed}|${trigger.coin}`);
      }
    }
    return keys;
  }

  remove(body: Json): RulesView {
    const id = String(body.id ?? "");
    if (!this.rules.some((stored) => stored.rule.id === id)) this.host.refuse(`there is no rule ${id}`);
    this.rules = this.rules.filter((stored) => stored.rule.id !== id);
    return this.view();
  }

  pause(body: Json): RulesView {
    if (typeof body.paused !== "boolean") this.host.refuse("missing field `paused`");
    this.paused = body.paused === true;
    this.pausedReason = null;
    // a pause by the Rules tab's own button is the person's
    this.pausedBy = this.paused ? "the person" : null;
    return this.view();
  }

  enable(body: Json): RulesView {
    const id = String(body.id ?? "");
    const stored = this.rules.find((candidate) => candidate.rule.id === id);
    if (!stored) return this.host.refuse(`there is no rule ${id}`);
    if (typeof body.enabled !== "boolean") this.host.refuse("missing field `enabled`");
    if (body.enabled === true) {
      const coins = new Set(this.rules.filter((s) => s.rule.enabled || s === stored).map((s) => s.rule.coin));
      if (coins.size > MAX_RULE_COINS) this.host.refuse(`enabled rules watch at most ${MAX_RULE_COINS} markets at once`);
    }
    stored.rule.enabled = body.enabled === true;
    if (!stored.rule.enabled) stored.now = null;
    return this.view();
  }

  /** CANCEL ALL, FLATTEN ALL and the dead man's switch pause every rule. */
  pauseAll(reason: string) {
    this.paused = true;
    this.pausedReason = `${reason} paused the rules`;
    this.pausedBy = reason;
  }

  /** The rules whose news trigger a headline matches (for the item's `matched`). */
  matchNews(item: Pick<NewsItem, "coins" | "headline">): { rule_id: string; name: string }[] {
    return this.rules
      .filter((stored) => stored.rule.triggers.some((trigger) => trigger.kind === "news" && newsMatches(trigger.keywords, stored.rule.coin, item.headline, item.coins)))
      .map((stored) => ({ rule_id: stored.rule.id, name: stored.rule.name }));
  }

  // the clock

  /** One step of the simulated clock: every rule judged, the ones whose condition turned true fired. */
  step() {
    const now = this.host.now();
    // a Smart Maker that closes is over: its fire says what it closed
    this.closes = this.closes.filter(({ action, over }) => {
      const done = over();
      if (done) Object.assign(action, done);
      return !done;
    });
    const news = this.host.news();
    // the leading markets: a quote of each, every tick, while the feeds are on (the desk judges on every quote it receives)
    this.refs.setAllowed(this.host.feedsOn());
    if (this.refs.allowed) {
      const wanted = this.wanted();
      this.refs.keepOnly(wanted);
      for (const key of wanted) {
        const [venue, coin] = key.split("|");
        const mid = this.host.leaderMid(coin);
        if (mid !== null) {
          this.refs.push(venue as (typeof FEEDS)[number], coin, now, mid);
          this.quotes += 1;
        }
      }
    }
    for (const stored of this.rules) {
      const { rule } = stored;
      stored.fires = stored.fires.filter((t) => now - t < HOUR_MS);
      stored.sent = stored.sent.filter((s) => now - s.t < HOUR_MS);
      const f = this.host.readings(rule.coin);
      const judged = rule.triggers.map((trigger) => judge(trigger, f, now, news, rule.coin, this.newsAllowed, this.refs));
      const truth = judged.map((j) => j.truth);
      const now_ = combine(rule.match, truth);
      const edge = now_ === true && stored.now !== true;
      stored.now = now_;
      stored.truth = truth;
      stored.readings = judged.map((j) => j.reading);
      if (!edge || !rule.enabled) continue;
      const left = stored.lastFired === null ? 0 : stored.lastFired + rule.cooldown_s * 1000 - now;
      const hold = this.paused ? "rules are paused" : left > 0 ? `cooling down, ${Math.ceil(left / 1000)} s left` : stored.fires.length >= rule.max_fires_per_hour ? `${stored.fires.length} fires in the last hour, the most it may` : null;
      if (hold) {
        stored.held = hold;
        continue;
      }
      stored.held = null;
      this.fire(stored, now);
    }
  }

  private fire(stored: Stored, now: number) {
    const { rule } = stored;
    const live = this.host.live();
    const cap = rule.max_notional_usd ?? 0;
    let sent = stored.sent.reduce((sum, entry) => sum + entry.usd, 0);
    const why = rule.triggers
      .map((_, i) => (stored.truth[i] === true ? stored.readings[i] : null))
      .filter(Boolean)
      .join(" · ");
    const actions: FireAction[] = [];
    for (const action of rule.actions) {
      const usd = action.kind === "smart_maker" ? action.usd : 0;
      const label = ACTION_SPECS[action.kind].label;
      let skip: string | null = null;
      if ((action.kind === "smart_maker" || action.kind === "close_position" || action.kind === "cancel_orders" || action.kind === "cancel_makers" || action.kind === "pause_smart_maker") && live && !rule.live) skip = "not armed for live: alerted instead";
      else if (usd > 0 && sent + usd > cap + 1e-9) skip = `$${sent.toFixed(0)} sent in the last hour, $${usd.toFixed(0)} more would pass Max notional $${cap.toFixed(0)}`;
      if (skip !== null) {
        this.host.alert("info", rule.coin, `rule ${rule.name}: ${label} skipped - ${skip}`);
        actions.push({ kind: action.kind, ok: false, detail: skip });
        continue;
      }
      if (usd > 0) {
        sent += usd;
        stored.sent.push({ t: now, usd });
      }
      let done: Done;
      let over: (() => Done | null) | undefined;
      if (action.kind === "alert") {
        this.host.alert("critical", rule.coin, `rule ${rule.name}: ${why}${action.text ? ` - ${action.text}` : ""}`);
        done = { ok: true, detail: "alerted" };
      } else if (action.kind === "smart_maker") done = this.host.smartMaker(rule.coin, action);
      else if (action.kind === "close_position") ({ over, ...done } = this.host.closePosition(rule.coin, action));
      else if (action.kind === "cancel_orders") done = this.host.cancelOrders(rule.coin);
      else if (action.kind === "cancel_makers") done = this.host.cancelMakers(action.scope, rule.coin, rule.triggers.flatMap((trigger) => (trigger.kind === "reference_move" ? [trigger.coin] : [])), rule.name);
      else if (action.kind === "pause_smart_maker") done = this.host.pauseMaker(action.seconds, rule.name);
      else {
        this.paused = true;
        this.pausedReason = `paused by rule ${rule.name}`;
        this.pausedBy = `rule ${rule.name}`;
        done = { ok: true, detail: "all rules paused" };
      }
      if (!done.ok) this.host.alert("info", rule.coin, `rule ${rule.name}: ${label} refused - ${done.detail}`);
      const entry: FireAction = { kind: action.kind, ...done };
      actions.push(entry);
      if (over) this.closes.push({ action: entry, over });
    }
    stored.lastFired = now;
    stored.fires.push(now);
    this.log.unshift({ t_ms: now, rule_id: rule.id, name: rule.name, coin: rule.coin, why, paper: !live, actions });
    if (this.log.length > LOG_KEEP) this.log.length = LOG_KEEP;
  }

  // the view

  private stateOf(stored: Stored, now: number): RuleView["state"] {
    const { rule } = stored;
    const fires = stored.fires.filter((t) => now - t < HOUR_MS).length;
    const cooling = stored.lastFired === null ? 0 : Math.max(0, stored.lastFired + rule.cooldown_s * 1000 - now);
    let status: RuleStatus;
    let detail: string;
    // a rule that reads a leading market cannot fire while the feeds are off
    const needsFeeds = !this.host.feedsOn() && rule.triggers.some((trigger) => trigger.kind === "reference_move") && (rule.match === "all" || rule.triggers.every((trigger) => trigger.kind === "reference_move"));
    if (!rule.enabled) [status, detail] = ["off", "switched off"];
    else if (needsFeeds) [status, detail] = ["needs_feeds", NEEDS_FEEDS];
    else if (this.paused) [status, detail] = ["paused", this.pausedReason ?? "rules are paused"];
    else if (cooling > 0) [status, detail] = ["cooling", `cooling ${Math.ceil(cooling / 1000)} s`];
    else if (fires >= rule.max_fires_per_hour) [status, detail] = ["capped", `${fires} of ${rule.max_fires_per_hour} fires this hour`];
    else if (stored.now === null) [status, detail] = ["no_data", stored.readings.find((_, i) => stored.truth[i] === null) ?? "waiting for the first evaluation"];
    // enabled and would fire, but not armed for a live desk, and its actions touch the exchange: on a live desk it only alerts
    else if (!rule.live && touchesExchange(rule.actions)) [status, detail] = ["dry", this.host.live() ? "alerts only: not armed for a live desk" : "fires on paper only: not armed for a live desk"];
    else [status, detail] = ["armed", stored.held ?? `${fires} of ${rule.max_fires_per_hour} fires this hour`];
    const known = stored.truth.length === rule.triggers.length;
    return {
      status,
      detail,
      now: stored.now,
      truth: known ? stored.truth : rule.triggers.map(() => null),
      readings: known ? stored.readings : rule.triggers.map(() => "waiting for the first evaluation"),
      last_fired_ms: stored.lastFired,
      fires_hour: fires,
      notional_hour: stored.sent.filter((s) => now - s.t < HOUR_MS).reduce((sum, s) => sum + s.usd, 0),
    };
  }

  /** `state.shield` and `rules.shield`: the Anti-Snipe Shield, judged by one function (./shield.ts) of the feeds, the rule book, the pause and the leaders. */
  shield(): ShieldView {
    return shieldView({ feedsOn: this.host.feedsOn(), deskLive: this.host.live(), paused: this.paused, pausedBy: this.pausedBy, rules: this.rules.map((stored) => stored.rule), leader: (venue, coin) => this.leaders.leader(venue, coin) });
  }

  /** `rules.leaders`: the leading markets the enabled rules read, one feed per venue and coin, each with the host it is connected to. */
  private leadersView(): NonNullable<RulesView["leaders"]> {
    const feeds: NonNullable<RulesView["leaders"]>["feeds"] = [];
    if (this.host.feedsOn()) {
      const keys = [...this.wanted()].map((key) => key.split("|") as [(typeof FEEDS)[number], string]);
      keys.sort((a, b) => FEEDS.indexOf(a[0]) - FEEDS.indexOf(b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      for (const [venue, coin] of keys) {
        const leader = this.leaders.leader(venue, coin);
        feeds.push({ venue: leader.venue, coin, state: leader.state, reason: leader.reason, age_ms: leader.state === "live" ? 40 : null, host: leader.host, time: leader.time, fallback: leader.fallback, line: leader.line });
      }
    }
    return { feeds, quotes: this.quotes, error: null };
  }

  view(): RulesView {
    const now = this.host.now();
    return {
      schema_version: 1,
      paused: this.paused,
      paused_reason: this.paused ? this.pausedReason : null,
      live: this.host.live(),
      news_allowed: this.newsAllowed,
      reference_allowed: this.host.feedsOn(),
      hold: this.host.hold(),
      leaders: this.leadersView(),
      shield: this.shield(),
      limits: { ...DEFAULT_LIMITS },
      rules: this.rules.map((stored) => ({ ...stored.rule, state: this.stateOf(stored, now) })),
      log: this.log.map((fire) => ({ ...fire, actions: fire.actions.map((action) => ({ ...action })) })),
    };
  }

  /** The push, at most twice a second and only when something changed. */
  push(): (RulesView & { t: "rules" }) | null {
    const now = this.host.now();
    if (now - this.lastPush < PUSH_GAP_MS) return null;
    const view = this.view();
    // the count of quotes grows on every tick: it alone is no change worth a push
    const key = JSON.stringify({ ...view, leaders: view.leaders ? { ...view.leaders, quotes: 0 } : undefined });
    if (key === this.lastKey) return null;
    this.lastKey = key;
    this.lastPush = now;
    return { t: "rules", ...view };
  }
}
