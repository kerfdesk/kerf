// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Top traders on the sandbox's simulated core: the best traders of a made-up leaderboard, the positions they hold on the simulated markets, and what they do with them.
// It speaks the desk's own protocol (`{"t": "top_traders"}`, `/api/top-traders`, `/api/top-traders/config`, `/api/top-traders/switch`, crates/kerf/src/core_toptraders.rs,
// docs/api-spec.md 3.31): off until the switch is turned on with consent, then the first ranking is "being read" for a moment, then the table; a trader is read every
// 3 seconds in turn and a position that changed between two reads is an event, an alert (at most 6 a minute) and a mark for the chart. Everything here is made up from
// the seed: no host is contacted, nothing leaves the page, and the leaderboard's names and addresses are not real accounts. The live fills are made up the same way:
// a few of the best-ranked traders with a position are "streamed" (the setting `live_max`, the room the desk's own account and the reserve leave), a fill of one of them
// is an event of `source: "fill"` with the exchange's own words, and the next read does not list it again. No DOM, erasable TypeScript only.

import { mulberry32 } from "./rng.ts";

type Json = Record<string, unknown>;

export const SIM_TOP_HOST = "stats-data.hyperliquid.xyz";
const SIM_TOP_URL = `https://${SIM_TOP_HOST}/Mainnet/leaderboard`;
const LOAD_MS = 2_500;
const SPACING_MS = 3_000;
const BUDGET_PER_MIN = 40;
const WEIGHT_PER_READ = 2;
const REFRESH_EVERY_MS = 1_200_000;
const REFRESH_COOLDOWN_MS = 300_000;
const POOL = 50;
const EVENTS_SENT = 60;
const ALERTS_PER_MIN = 6;
const PUSH_EVERY_MS = 2_000;
const HEARTBEAT_MS = 10_000;
/** the streams connect a moment after they are asked for, and a streamed trader fills now and then */
const LIVE_CONNECT_MS = 1_200;
const LIVE_FILL_EVERY_MS = 5_000;
const ALLOWANCE = 10;
const LIVE_MAX_CEILING = 8;
const LIVE_DEFAULT = 4;
/** what the desk answers to a number of streams out of range (crates/kerf/src/api_top_traders.rs) */
const LIVE_MAX_REFUSAL = "Top traders can follow 0 to 8 traders live: live_max is a whole number from 0 to 8";
const NAMES = ["BobbyBigSize", "Sapphire", "gigabrain.hl", "MomentumMona", "FundingFarmer", "tortoise", "LiquidityLarry", "0xKestrel", "NightOwl", "ThetaGang", "ProfitPriest", "delta-neutral-dan", "Wintermute-ish", "SolSurfer", "BasisBuddha", "oracle_oscar", "PerpPilot", "HLP-hunter", "quietwhale", "SqueezeSam"];

export interface TopHost {
  now(): number;
  selected(): string;
  /** the simulated perp markets: what a trader can hold, and the price of each now */
  perps(): { coin: string; mid: number; szDecimals: number }[];
  refuse(message: string, status?: number, code?: string): never;
  /** an alert of the desk (the X-Ray kind): the signal sound only for the market on screen */
  alert(coin: string, message: string, sound?: "signal"): void;
  /** the push of the desk */
  send(message: Json): void;
  /** the hello changed (the switch is named in it) */
  announce(): void;
}

interface SimPosition {
  coin: string;
  szi: number;
  entry: number;
  leverage: number;
  cross: boolean;
}

interface SimTrader {
  address: string;
  name: string | null;
  account_value: number;
  /** result and return per window */
  pnl: Record<string, number>;
  roi: Record<string, number>;
  volume: number;
  positions: SimPosition[];
  readMs: number | null;
}

interface SimEvent {
  id: number;
  t_ms: number;
  rank: number;
  address: string;
  name: string | null;
  coin: string;
  change: "opened" | "increased" | "reduced" | "closed" | "flipped";
  side: "long" | "short";
  before_szi: number;
  after_szi: number;
  delta: number;
  px: number;
  usd: number;
  since_ms: number | null;
  text: string;
  alert: boolean;
  source: "poll" | "fill";
  fill_time_ms: number | null;
  dir: string | null;
  closed_pnl: number | null;
  fills: number | null;
}

/** A change the live stream told: what the exchange's own words and the sum of the fills say of it. */
interface SimFill {
  time: number;
  since: number;
  fills: number;
}

const WINDOW_SCALE: Record<string, number> = { day: 0.05, week: 0.3, month: 1, all_time: 4.2 };
const hex = (rng: () => number, n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
const shortOf = (address: string) => `${address.slice(0, 6)}..${address.slice(-4)}`;
const group = (value: number, digits: number) => value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

function sizeText(size: number): string {
  const abs = Math.abs(size);
  return abs >= 100 ? abs.toFixed(0) : abs >= 1 ? abs.toFixed(1) : abs.toPrecision(2);
}

function pxText(px: number): string {
  return px >= 1000 ? group(px, 0) : px >= 10 ? group(px, 2) : group(px, 4);
}

export class SimTopTraders {
  private host: TopHost;
  private seed: number;
  private pool: SimTrader[] = [];
  /** the switch */
  private on = false;
  private source: "cli" | "config" | "off" = "off";
  private settings: { count: number; window: string; alerts: boolean; live_fills: boolean; live_max: number } = { count: 20, window: "week", alerts: true, live_fills: true, live_max: LIVE_DEFAULT };
  /** the unique accounts the sandbox's own desk follows (the real desk counts the desks of its process) */
  private deskUsers = 1;
  /** the streams: when they were asked for, the last message of each, a fill every few seconds in turn */
  private liveSince: number | null = null;
  private liveMessages = new Map<string, { last: number; messages: number; fills: number }>();
  private liveCursor = 0;
  private lastFill = 0;
  /** test hooks: the streams are given up (a refusal of the exchange), and the desk refuses the next change of `live_max` */
  private liveFailure: string | null = null;
  private liveFailureAt = 0;
  private fillCount = 0;
  private refuseLiveMax = false;
  private loadedAt: number | null = null;
  private loadStarted = 0;
  private failure: string | null = null;
  private failureAt = 0;
  private lastOk: number | null = null;
  private checks = 0;
  private downloads = 0;
  private refreshAskedMs = 0;
  private cursor = 0;
  private lastRead = 0;
  private reads = 0;
  private events: SimEvent[] = [];
  private nextId = 1;
  private alertTimes: number[] = [];
  private lastPush = 0;
  private dirty = true;
  /** the network the page was told (a test sets another: the desk says "unavailable") */
  private network = "mainnet";

  constructor(host: TopHost, seed: number) {
    this.host = host;
    this.seed = seed;
  }

  // ---- what the page and the tests ask

  /** The switch is on (the hello's `zero_trust.top_traders`). */
  isOn(): boolean {
    return this.on;
  }

  hosts(): string[] {
    return this.on ? [SIM_TOP_HOST] : [];
  }

  /** Test hook: the file cannot be read ("the leaderboard host answered HTTP 503"): `no_data` before a ranking, `stale` after one. null mends it. */
  setFailure(reason: string | null): void {
    this.failure = reason;
    this.failureAt = this.host.now();
    this.dirty = true;
  }

  /** Test hook: the streams are given up with this reason (`fallback`: every trader is polled); null mends it. */
  setLiveFailure(reason: string | null): void {
    this.liveFailure = reason;
    this.liveFailureAt = this.host.now();
    this.dirty = true;
  }

  /** Test hook: the desks of the process follow this many unique accounts (what the warning of a high number of streams is worked out from). */
  setDeskUsers(count: number): void {
    this.deskUsers = Math.max(0, Math.min(3, Math.round(count)));
    this.dirty = true;
  }

  /** Test hook: the desk answers HTTP 400 to the next change of `live_max`, in the words it uses for a number out of range. */
  setLiveMaxRefused(refused: boolean): void {
    this.refuseLiveMax = refused;
  }

  /** Test hook: the desk is on another network (it says `unavailable` on testnet). */
  setNetwork(network: string): void {
    this.network = network;
    this.dirty = true;
  }

  /** Test hook: the switch as the command line left it. */
  setSource(source: "cli" | "config" | "off"): void {
    this.source = source;
    this.on = source !== "off";
    if (this.on && this.loadedAt === null) this.start();
    this.dirty = true;
  }

  handles(method: string, path: string): boolean {
    if (path === "/api/top-traders") return method === "GET";
    if (path === "/api/top-traders/config") return method === "POST";
    return path === "/api/top-traders/switch";
  }

  request(method: string, path: string, body: Json): unknown {
    if (path === "/api/top-traders") return this.message();
    if (path === "/api/top-traders/config") return this.configure(body);
    if (method === "GET") return this.switchView();
    return this.change(body);
  }

  // ---- the switch

  private switchView(): Json {
    return { enabled: this.on, source: this.source, host: SIM_TOP_HOST, hosts: [SIM_TOP_HOST], url: SIM_TOP_URL, restart_required: false };
  }

  private change(body: Json): Json {
    const enabled = body.enabled === true;
    if (enabled && body.consent !== true) {
      this.host.refuse("Turning Top traders on needs your consent: the desk will download Hyperliquid's public leaderboard file (about 39 MB, once an hour or so) from stats-data.hyperliquid.xyz, a host it contacts for nothing else, and read the positions of the best traders from Hyperliquid's API (read-only: no key, no order, nothing of your account). Hyperliquid does not document that file and can change or remove it.", 400, "consent_required");
    }
    if (!enabled && this.source === "cli") this.host.refuse("KERF was started with --allow-top-traders, which wins over this switch: start it without that option to turn Top traders off", 409);
    if (this.source !== "cli") {
      this.source = enabled ? "config" : "off";
      this.on = enabled;
      if (enabled) this.start();
      else this.stop();
    }
    this.dirty = true;
    this.host.announce();
    this.host.send(this.message());
    return this.switchView();
  }

  private start(): void {
    if (this.pool.length === 0) this.pool = this.build();
    this.loadStarted = this.host.now();
    this.loadedAt = null;
    this.events = [];
    this.alertTimes = [];
    this.cursor = 0;
    this.reads = 0;
    this.checks = 1;
    this.liveSince = null;
    this.liveMessages.clear();
    for (const trader of this.pool) trader.readMs = null;
  }

  private stop(): void {
    this.loadedAt = null;
    this.events = [];
    this.lastOk = null;
    this.checks = 0;
    this.downloads = 0;
  }

  // ---- the settings

  private configure(body: Json): Json {
    const next = { ...this.settings };
    if (body.count !== undefined) {
      const count = Number(body.count);
      if (!Number.isInteger(count) || count < 1 || count > 50) this.host.refuse("count: at least 1 and at most 50 traders can be followed");
      next.count = count;
    }
    if (body.window !== undefined) {
      if (typeof body.window !== "string" || !(body.window in WINDOW_SCALE)) this.host.refuse(`window: unknown variant ${JSON.stringify(body.window)}, expected one of "day", "week", "month", "all_time"`);
      next.window = body.window as string;
    }
    if (body.alerts !== undefined) next.alerts = body.alerts === true;
    if (body.live_fills !== undefined) {
      if (typeof body.live_fills !== "boolean") this.host.refuse("live_fills: invalid type: expected a boolean");
      next.live_fills = body.live_fills;
    }
    if (body.live_max !== undefined) {
      const value = body.live_max;
      if (this.refuseLiveMax || typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > LIVE_MAX_CEILING) this.host.refuse(LIVE_MAX_REFUSAL);
      next.live_max = value;
    }
    this.settings = next;
    if (body.refresh === true) {
      if (!this.on) this.host.refuse("Top traders is off: switch it on first");
      const now = this.host.now();
      if (this.refreshAskedMs !== 0 && now - this.refreshAskedMs < REFRESH_COOLDOWN_MS) this.host.refuse(`the leaderboard was asked for less than ${REFRESH_COOLDOWN_MS / 60_000} minutes ago`);
      this.refreshAskedMs = now;
      this.checks += 1;
    }
    this.dirty = true;
    this.host.send(this.message());
    return { settings: { ...this.settings } };
  }

  // ---- the made-up leaderboard

  private build(): SimTrader[] {
    const rng = mulberry32((this.seed ^ 0x70b7) >>> 0);
    const perps = this.host.perps();
    const traders: SimTrader[] = [];
    for (let i = 0; i < POOL; i += 1) {
      const address = `0x${hex(rng, 40)}`;
      const named = rng() < 0.45;
      const base = 2e5 + rng() * rng() * 9e6;
      const pnl: Record<string, number> = {};
      const roi: Record<string, number> = {};
      for (const [id, scale] of Object.entries(WINDOW_SCALE)) {
        pnl[id] = Math.round(base * scale * (0.4 + rng() * 1.2));
        roi[id] = Math.round((0.01 + rng() * 0.9) * (id === "day" ? 0.1 : id === "week" ? 0.4 : id === "all_time" ? 6 : 1) * 1000) / 1000;
      }
      const held = 1 + Math.floor(rng() * 5);
      const coins = [...perps].sort(() => rng() - 0.5).slice(0, held);
      const positions: SimPosition[] = coins.map((market) => {
        const usd = 4e4 + rng() * rng() * 6e6;
        const entry = market.mid * (1 + (rng() - 0.5) * 0.08);
        return { coin: market.coin, szi: (rng() < 0.55 ? 1 : -1) * (usd / entry), entry, leverage: [3, 5, 10, 15, 20, 25][Math.floor(rng() * 6)], cross: rng() < 0.7 };
      });
      traders.push({ address, name: named ? NAMES[Math.floor(rng() * NAMES.length)] : null, account_value: Math.round(2e4 + base * (1 + rng() * 6)), pnl, roi, volume: Math.round(base * 40 * (0.3 + rng())), positions, readMs: null });
    }
    return traders;
  }

  /** The followed traders in rank order for the window and the count. */
  private ranking(): { rank: number; trader: SimTrader }[] {
    const window = this.settings.window;
    return [...this.pool]
      .sort((a, b) => b.pnl[window] - a.pnl[window])
      .slice(0, this.settings.count)
      .map((trader, index) => ({ rank: index + 1, trader }));
  }

  private mids(): Map<string, { mid: number; szDecimals: number }> {
    return new Map(this.host.perps().map((market) => [market.coin, { mid: market.mid, szDecimals: market.szDecimals }]));
  }

  private state(): { state: string; reason: string | null } {
    if (!this.on) return { state: "off", reason: null };
    if (this.network !== "mainnet") return { state: "unavailable", reason: "Top traders follows Hyperliquid's mainnet leaderboard: this desk is on testnet" };
    if (this.failure !== null) return { state: this.loadedAt !== null ? "stale" : "no_data", reason: this.failure };
    // the first ranking is read in a moment of the simulated clock: until a tick has seen it, the desk says so
    return { state: this.loadedAt === null ? "loading" : "ok", reason: null };
  }

  // ---- time

  /** Once a tick: the first ranking arrives, a trader is read in turn, a position that changed is an event. */
  step(): void {
    if (!this.on || this.network !== "mainnet") return;
    const now = this.host.now();
    if (this.loadedAt === null && this.failure === null && now - this.loadStarted >= LOAD_MS) {
      this.loadedAt = now;
      this.lastOk = now;
      this.downloads = 1;
      // the sandbox does not make a visitor wait a minute for the first pass: every trader of the pool has been read once, a few seconds apart, and the reads that
      // follow (one every 3 seconds) are the ones that can find a change
      this.pool.forEach((trader, index) => {
        trader.readMs = now - ((index * 2_500) % 55_000) - 1_000;
      });
      this.dirty = true;
    }
    if (this.loadedAt === null) return;
    this.liveTick(now);
    if (now - this.lastRead < SPACING_MS) return;
    this.lastRead = now;
    const followed = this.ranking();
    if (followed.length === 0) return;
    const { rank, trader } = followed[this.cursor % followed.length];
    this.cursor += 1;
    this.read(rank, trader, now);
  }

  private read(rank: number, trader: SimTrader, now: number): void {
    const mids = this.mids();
    const rng = mulberry32((this.seed + this.reads * 7919 + rank) >>> 0);
    const before = new Map(trader.positions.map((position) => [position.coin, position.szi]));
    const first = trader.readMs === null;
    // now and then the trader trades: a position opens, grows, shrinks, closes or flips. A trader that is streamed is not left to the read: the stream tells
    // what it does (`liveTick`), and the read finds the position where the fills left it
    if (!first && !this.liveMessages.has(trader.address) && rng() < 0.4) this.trade(trader, rng, mids);
    trader.readMs = now;
    this.reads += 1;
    if (first) {
      this.dirty = true;
      return;
    }
    for (const position of trader.positions) {
      const was = before.get(position.coin) ?? 0;
      this.record(rank, trader, position.coin, was, position.szi, position.entry, mids, now);
    }
    for (const [coin, was] of before) if (!trader.positions.some((position) => position.coin === coin)) this.record(rank, trader, coin, was, 0, 0, mids, now);
    this.dirty = true;
  }

  /** A trader trades: a position opens, grows, shrinks, closes or flips. */
  private trade(trader: SimTrader, rng: () => number, mids: Map<string, { mid: number; szDecimals: number }>): void {
    const coins = [...mids.keys()];
    const coin = coins[Math.floor(rng() * coins.length)];
    const market = mids.get(coin);
    if (!market) return;
    const had = trader.positions.find((position) => position.coin === coin);
    const usd = 6e4 + rng() * 2e6;
    if (!had) trader.positions.push({ coin, szi: (rng() < 0.5 ? 1 : -1) * (usd / market.mid), entry: market.mid, leverage: [5, 10, 20][Math.floor(rng() * 3)], cross: true });
    else {
      const roll = rng();
      if (roll < 0.3) had.szi *= 1.3;
      else if (roll < 0.6) had.szi *= 0.6;
      else if (roll < 0.8) trader.positions = trader.positions.filter((position) => position !== had);
      else had.szi = -had.szi * 0.8;
    }
  }

  // ---- the streams

  /** The places of the allowance the desk keeps free for other programs at the setting: 3 up to the default, 1 above it. */
  private reserve(): number {
    return this.settings.live_max <= LIVE_DEFAULT ? 3 : 1;
  }

  /** The streams the desk may hold: the setting, or what the desk's own accounts and the reserve leave of the ten, whichever is less. */
  private room(): number {
    return Math.max(0, Math.min(this.settings.live_max, ALLOWANCE - this.deskUsers - this.reserve()));
  }

  /** The traders followed live: none while the setting, a refusal or the ranking says none, else the best ranked among those that hold a position, at most the room. */
  private liveTraders(followed: { rank: number; trader: SimTrader }[]): { rank: number; trader: SimTrader }[] {
    const s = this.settings;
    if (!s.live_fills || s.live_max === 0 || this.liveFailure !== null || this.loadedAt === null) return [];
    return followed.filter((entry) => entry.trader.readMs !== null && entry.trader.positions.length > 0).slice(0, this.room());
  }

  /** Once a tick: the streams are asked for, connect a moment later, and a streamed trader fills now and then. */
  private liveTick(now: number): void {
    const set = this.liveTraders(this.ranking());
    if (set.length === 0) {
      if (this.liveSince !== null) {
        this.liveSince = null;
        this.liveMessages.clear();
        this.dirty = true;
      }
      return;
    }
    if (this.liveSince === null) {
      this.liveSince = now;
      this.dirty = true;
    }
    if (now - this.liveSince < LIVE_CONNECT_MS) return;
    // a place given up is gone, a new one starts with its snapshot
    for (const address of [...this.liveMessages.keys()]) if (!set.some((entry) => entry.trader.address === address)) this.liveMessages.delete(address);
    for (const { trader } of set) {
      if (!this.liveMessages.has(trader.address)) {
        this.liveMessages.set(trader.address, { last: now, messages: 1, fills: 0 });
        this.dirty = true;
      }
    }
    if (now - this.lastFill < LIVE_FILL_EVERY_MS) return;
    this.lastFill = now;
    const { rank, trader } = set[this.liveCursor % set.length];
    this.liveCursor += 1;
    this.fill(rank, trader, now);
  }

  /** A streamed trader trades: the change is told by the fills, with the exchange's own words and the price of the fill, a few hundred milliseconds after it. */
  private fill(rank: number, trader: SimTrader, now: number): void {
    const mids = this.mids();
    this.fillCount += 1;
    const rng = mulberry32((this.seed + this.fillCount * 6007 + rank) >>> 0);
    const before = new Map(trader.positions.map((position) => [position.coin, position.szi]));
    this.trade(trader, rng, mids);
    const since = 120 + Math.floor(rng() * 380);
    const told: SimFill = { time: now - since, since, fills: 1 + Math.floor(rng() * 4) };
    let any = false;
    for (const position of trader.positions) any = this.record(rank, trader, position.coin, before.get(position.coin) ?? 0, position.szi, position.entry, mids, now, told) || any;
    for (const [coin, was] of before) if (!trader.positions.some((position) => position.coin === coin)) any = this.record(rank, trader, coin, was, 0, 0, mids, now, told) || any;
    const stream = this.liveMessages.get(trader.address);
    if (stream && any) {
      stream.last = now - since;
      stream.messages += 1;
      stream.fills += told.fills;
    }
    this.dirty = true;
  }

  private record(rank: number, trader: SimTrader, coin: string, was: number, now: number, entry: number, mids: Map<string, { mid: number; szDecimals: number }>, at: number, told?: SimFill): boolean {
    if (Math.abs(now - was) < 1e-9) return false;
    const mark = mids.get(coin)?.mid ?? entry;
    const usd = Math.abs(now - was) * mark;
    if (usd < 1_000) return false;
    const change = was === 0 ? "opened" : now === 0 ? "closed" : Math.sign(now) !== Math.sign(was) ? "flipped" : Math.abs(now) > Math.abs(was) ? "increased" : "reduced";
    const side = (now !== 0 ? now : was) > 0 ? "long" : "short";
    const name = trader.name ?? shortOf(trader.address);
    const px = change === "opened" || change === "flipped" ? entry : mark;
    const text =
      change === "opened"
        ? `#${rank} ${name} opened ${side.toUpperCase()} ${coin} ${sizeText(now)} at ${pxText(px)}`
        : change === "flipped"
          ? `#${rank} ${name} flipped to ${side.toUpperCase()} ${coin} ${sizeText(now)} at ${pxText(px)}`
          : change === "closed"
            ? `#${rank} ${name} closed ${side.toUpperCase()} ${coin} (was ${sizeText(was)}) near ${pxText(px)}`
            : `#${rank} ${name} ${change} ${side.toUpperCase()} ${coin} by ${sizeText(now - was)} to ${sizeText(now)} near ${pxText(px)}`;
    this.alertTimes = this.alertTimes.filter((time) => at - time < 60_000);
    const announce = this.settings.alerts && this.alertTimes.length < ALERTS_PER_MIN;
    if (announce) {
      this.alertTimes.push(at);
      this.host.alert(coin, text, coin === this.host.selected() ? "signal" : undefined);
    }
    const id = this.nextId++;
    // the exchange's own words for a fill (`dir`): what it did to the position, and for a flip the side it left and the side it went to
    const was_side = was > 0 ? "Long" : "Short";
    const dir = change === "flipped" ? `${was_side} > ${side === "long" ? "Long" : "Short"}` : change === "opened" || change === "increased" ? `Open ${side === "long" ? "Long" : "Short"}` : `Close ${was_side}`;
    // a fill that closes something realises a profit or a loss (made up from the event's number: the sandbox has no entry to take it from)
    const realised = change === "reduced" || change === "closed" || change === "flipped" ? Math.round((((id * 37) % 21) - 6) / 100 * usd) : 0;
    this.events.unshift({
      id,
      t_ms: at,
      rank,
      address: trader.address,
      name: trader.name,
      coin,
      change,
      side,
      before_szi: was,
      after_szi: now,
      delta: now - was,
      px,
      usd: Math.round(usd),
      since_ms: told ? told.since : null,
      text,
      alert: announce,
      source: told ? "fill" : "poll",
      fill_time_ms: told ? told.time : null,
      dir: told ? dir : null,
      closed_pnl: told ? realised : null,
      fills: told ? told.fills : null,
    });
    if (this.events.length > EVENTS_SENT) this.events.length = EVENTS_SENT;
    return true;
  }

  /** The `live` part of the view: the state of the streams, the sentence for the panel and the numbers behind the warning (docs/api-spec.md 3.31). */
  private liveView(followed: { rank: number; trader: SimTrader }[], streamed: { rank: number; trader: SimTrader }[], connected: boolean, periodMs: number, now: number): Json {
    const s = this.settings;
    const room = this.room();
    const period = Math.round(periodMs / 1000);
    const left = Math.max(0, ALLOWANCE - this.deskUsers - room);
    let state: string;
    let reason: string | null = null;
    if (!s.live_fills || s.live_max === 0) state = "off";
    else if (this.liveFailure !== null) {
      state = "fallback";
      reason = this.liveFailure;
    } else if (room === 0) {
      state = "unavailable";
      reason = `no room for streams: the exchange allows ${ALLOWANCE} streamed accounts per IP and the desks use ${this.deskUsers}`;
    } else if (streamed.length === 0) {
      state = "idle";
      reason = "no followed trader holds a position yet";
    } else state = connected ? "on" : "connecting";
    const streams = state === "on" || state === "connecting" ? streamed.length : 0;
    const used = this.deskUsers + streams;
    const retryAt = state === "fallback" ? this.liveFailureAt + 600_000 : null;
    let summary: string;
    if (state === "off") summary = s.live_fills && s.live_max === 0 ? `No trader is followed live (the setting is 0): every trader is read every ${period} s.` : `Live fills are off: every trader is read every ${period} s.`;
    else if (state === "fallback") summary = `Live fills are paused, every trader is read every ${period} s: ${reason}. Next try in ${Math.max(1, Math.ceil(((retryAt ?? now) - now) / 60_000))} min.`;
    else if (state === "unavailable") summary = `None live, every trader is read every ${period} s: ${reason}.`;
    else if (state === "idle") summary = `None live yet, every trader is read every ${period} s: ${reason}.`;
    else if (followed.length > 0 && streams >= followed.length) summary = `All ${streams} followed traders are live; their positions are still read every ${period} s to confirm them. The exchange allows ${ALLOWANCE} streamed accounts per IP and this desk uses ${used}.`;
    else summary = `${streams} of ${Math.min(s.live_max, followed.length)} live${streams >= s.live_max ? " (the setting)" : ""}; the rest are read every ${period} s: the exchange allows ${ALLOWANCE} streamed accounts per IP and this desk uses ${used}.`;
    const messages = [...this.liveMessages.values()];
    return {
      enabled: s.live_fills,
      state,
      reason,
      summary,
      streams,
      acked: state === "on" ? streams : 0,
      max: LIVE_MAX_CEILING,
      max_setting: s.live_max,
      room,
      others_left: left,
      warning: s.live_max <= LIVE_DEFAULT ? null : `Other programs on this IP address will have ${left} streamed account${left === 1 ? "" : "s"} left.`,
      allowance: ALLOWANCE,
      reserve: this.reserve(),
      desk_users: this.deskUsers,
      desk_connections: 3,
      used,
      connection_open: streams > 0,
      connected: state === "on",
      last_rx_ms: messages.length > 0 ? Math.max(...messages.map((entry) => entry.last)) : null,
      retry_at_ms: retryAt,
      dropped: 0,
      queue: { frames: 0, fills: 0, cap_fills: 4_000, pushed_fills: messages.reduce((sum, entry) => sum + entry.fills, 0), dropped_fills: 0, dropped_control: 0 },
      traders: state === "on" ? streamed.map(({ rank, trader }) => ({ rank, address: trader.address, since_ms: this.liveSince, acked: true, messages: this.liveMessages.get(trader.address)?.messages ?? 1, fills: this.liveMessages.get(trader.address)?.fills ?? 0, last_message_ms: this.liveMessages.get(trader.address)?.last ?? null })) : [],
    };
  }

  /** Whether a push is due: on change, at most every 2 s, and at least every 10 s. */
  pushDue(): boolean {
    const now = this.host.now();
    const since = now - this.lastPush;
    if (since < PUSH_EVERY_MS) return false;
    if (!this.dirty && since < HEARTBEAT_MS) return false;
    return this.on || this.dirty;
  }

  // ---- the view

  /** The view of `/api/top-traders` and of the push, for the selected market. */
  message(): Json {
    const now = this.host.now();
    this.lastPush = now;
    this.dirty = false;
    const { state, reason } = this.state();
    const on = state !== "off";
    const coin = this.host.selected();
    const source = {
      host: SIM_TOP_HOST,
      checks: this.checks,
      downloads: this.downloads,
      not_modified: Math.max(0, this.checks - this.downloads),
      last_ok_ms: this.lastOk,
      last_download_ms: this.lastOk,
      next_check_ms: on && state !== "unavailable" ? (this.failure !== null ? this.failureAt + 120_000 : (this.lastOk ?? now) + REFRESH_EVERY_MS) : null,
      refresh_every_ms: REFRESH_EVERY_MS,
      bytes: this.downloads > 0 ? 39_042_296 : 0,
      rows: this.downloads > 0 ? 47_744 : 0,
      rows_skipped: 0,
      took_ms: this.downloads > 0 ? 16_400 : null,
      error: this.failure !== null ? { reason: this.failure, at_ms: this.failureAt } : null,
    };
    const view: Json = {
      t: "top_traders",
      enabled: on,
      state,
      reason,
      last_good_ms: this.lastOk,
      at_ms: now,
      network: this.network,
      settings: { ...this.settings },
      note: null,
      source,
      coin,
      traders: [],
      events: [],
      marks: [],
      live: null,
    };
    if (!on || state === "unavailable") return view;
    const followed = this.loadedAt !== null ? this.ranking() : [];
    const mids = this.mids();
    const period = Math.max(60_000, SPACING_MS * this.settings.count);
    view.status = {
      window: this.settings.window,
      count: this.settings.count,
      traders: followed.length,
      read: followed.filter((entry) => entry.trader.readMs !== null).length,
      period_ms: period,
      spacing_ms: SPACING_MS,
      budget_per_min: BUDGET_PER_MIN,
      weight_per_read: WEIGHT_PER_READ,
      used_last_min: Math.min(BUDGET_PER_MIN, this.reads * WEIGHT_PER_READ),
      in_flight: false,
      paused_until: null,
      stats: { reads: this.reads, errors: 0, rate_limited: 0, events: this.events.length, last_error: null },
    };
    const marks: Json[] = [];
    const streamed = this.liveTraders(followed);
    const connected = streamed.length > 0 && this.liveSince !== null && now - this.liveSince >= LIVE_CONNECT_MS;
    const streamedAddresses = new Set(streamed.map((entry) => entry.trader.address));
    const traders = followed.map(({ rank, trader }) => {
      const stream = connected && streamedAddresses.has(trader.address) ? this.liveMessages.get(trader.address) : undefined;
      const read = trader.readMs !== null;
      const positions = trader.positions
        .map((position) => {
          const mark = mids.get(position.coin)?.mid ?? position.entry;
          const value = Math.abs(position.szi) * mark;
          const long = position.szi > 0;
          const liq = position.entry * (long ? 1 - 0.92 / position.leverage : 1 + 0.92 / position.leverage);
          return { coin: position.coin, side: long ? "long" : "short", szi: position.szi, size: Math.abs(position.szi), entry_px: position.entry, mark_px: mark, liquidation_px: liq, unrealized_pnl: position.szi * (mark - position.entry), leverage: position.leverage, cross: position.cross, position_value: value };
        })
        .sort((a, b) => b.position_value - a.position_value);
      const label = trader.name ?? shortOf(trader.address);
      if (read) {
        for (const position of positions) {
          if (position.coin === coin) marks.push({ rank, address: trader.address, label, name: trader.name, side: position.side, size: position.size, entry_px: position.entry_px, liquidation_px: position.liquidation_px, unrealized_pnl: position.unrealized_pnl, leverage: position.leverage, position_value: position.position_value, read_ms: trader.readMs, stale: false });
        }
      }
      return {
        rank,
        address: trader.address,
        name: trader.name,
        label,
        pnl: trader.pnl[this.settings.window],
        roi: trader.roi[this.settings.window],
        volume: trader.volume,
        account_value: trader.account_value,
        perp_value: read ? Math.round(positions.reduce((sum, position) => sum + position.position_value / position.leverage, 0) * 1.4) : null,
        read_ms: trader.readMs,
        stale: false,
        error: null,
        positions: read ? positions.slice(0, 8) : [],
        positions_total: read ? positions.length : 0,
        exposure_usd: read ? Math.round(positions.reduce((sum, position) => sum + position.position_value, 0)) : 0,
        live: stream !== undefined,
        live_ms: stream ? stream.last : null,
      };
    });
    view.live = this.liveView(followed, streamed, connected, period, now);
    view.traders = traders;
    view.events = this.events;
    view.marks = marks;
    return view;
  }
}
