// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// X-Ray on the sandbox's simulated core: a few whale accounts and a vault (HLP) with member
// accounts that hold positions on the simulated markets, trade in its tape and are liquidated when
// the simulated price reaches their liquidation prices, and the scanner that reads them under the
// desk's budget, labels what they did and draws the liquidation zones. It speaks the desk's own
// protocol (`{"t": "xray"}`, `/api/xray*`, crates/kerf/src/core_xray.rs, crates/hl-engines/src/xray.rs).
//
// Every row of the tape is explained by the positions below it: an order changes the position of
// its taker and, when a vault member takes the other side, the member's; the intent of a row is
// what the scanner can know from its last read of the account and the prints it saw since (marked
// as an estimate), and a read confirms it. A position that changed on a market the scanner does
// not follow shows only through a read of a watched account (a `read` row). The prints of an order
// are prints of the market: the tape, the recording and the resting orders of the desk see them.
// Now and then one of the cross-margin whales loses margin (a withdrawal, funding, a loss elsewhere) until its liquidation price meets the
// mark, so the tape meets a LIQUIDATION and a dossier open on it shows the liquidation price coming in. An address the sandbox does not
// simulate holds positions on some dexs, or nothing at all. Everything here is made up from the seed and the address: the dossier says so.
// What the sandbox does not do: keep anything between visits (the settings are in this page).
// No DOM, erasable TypeScript only.

import { HLP_VAULT, MAX_BUDGET, MIN_BUDGET, MIN_POSITION_FLOOR_USD, MIN_PRINT_FLOOR_USD, SCAN_MARKETS_CAP, WATCH_CAP, isAddress } from "../xray.ts";
import { hash32, syntheticFills, syntheticPositions, type BookFill, type BookQuote } from "./book.ts";
import { mulberry32 } from "./rng.ts";
import type { Dossier, DossierAnswer, DossierFill, DossierPosition, Network, Xray, XrayConfig, XrayIntent, XrayMagnet, XrayPosition, XrayRow, XrayStatus, XrayWatchEntry, XrayWatchKind, XrayWhale } from "../types";

const WEIGHT_PER_READ = 20;
const READ_MS = 250;
const CONFIRM_AFTER_MS = 1_500;
const TTL_WATCHED_MS = 60_000;
const TTL_ACTIVE_MS = 90_000;
const TTL_WHALE_MS = 300_000;
const TTL_SMALL_MS = 1_800_000;
const ESTIMATE_MAX_AGE_MS = 600_000;
const MAGNET_MAX_AGE_MS = 1_800_000;
const MAGNET_GAP_BPS = 20;
const MAGNET_RANGE_BPS = 2_500;
const MAGNETS_MAX = 16;
const ROWS_KEEP = 200;
const ROWS_SENT = 120;
const WHALES_SENT = 40;
const WATCHED_MIN_USD = 1_000;
const EPS = 1e-9;

// the dossier of an account (crates/kerf/src/core_dossier.rs): the numbers of the desk's own budget
/** The most weight a minute X-Ray may spend, the scanner and the dossiers together. */
export const DOSSIER_BUDGET_PER_MIN = 240;
const DOSSIER_TTL_MS = 60_000;
const DOSSIERS_KEPT = 32;
const DOSSIERS_AT_ONCE = 4;
const POSITIONS_WEIGHT = 2;
const FILLS_WEIGHT = 20;
const FILLS_EXTRA_MAX = 100;
const FILLS_SENT = 60;
const SEEN_SENT = 20;
const FILLS_WINDOW_H = 24;
const POSITIONS_READ_MS = 250;
const FILLS_READ_MS = 400;
/** An ask nobody finished is dropped after this long. */
const ASK_TIMEOUT_MS = 90_000;
const FILLS_RECORDED = 240;

export const DEFAULT_CONFIG: XrayConfig = { enabled: true, min_print_usd: 100_000, min_position_usd: 500_000, budget_per_min: 200, watch: [], scan_markets: ["BTC", "ETH", "HYPE"] };

const LABELS: Record<XrayIntent, string> = {
  open_long: "OPEN LONG",
  add_long: "ADD LONG",
  close_long: "CLOSE LONG",
  open_short: "OPEN SHORT",
  add_short: "ADD SHORT",
  close_short: "CLOSE SHORT",
  flip: "FLIP / REVERSE",
  liquidation: "LIQUIDATION",
};

/** A market as the accounts see it. */
export interface XrayQuote {
  coin: string;
  name: string;
  /** "" is the main dex */
  dex: string;
  mid: number;
  bid: number;
  ask: number;
  tick: number;
  lot: number;
  szDecimals: number;
  maxLeverage: number;
  /** the usual size of one book level, USD */
  depthUsd: number;
}

/** What the scanner and its accounts need of the simulated desk. */
export interface XrayHost {
  now(): number;
  selected(): string;
  /** the market feed is up: nothing trades or is read while it is down */
  live(): boolean;
  refuse(message: string): never;
  /** a perp market, null for an unknown one or a spot pair */
  quote(coin: string): XrayQuote | null;
  /** every perp market of the desk, on every dex */
  perps(): XrayQuote[];
  /** an alert with the signal sound (`alert_with_sound`) */
  alert(coin: string, message: string): void;
  /** an order of an account landed in the market's tape: its prints, at these prices, `sz` in all */
  tape(coin: string, buy: boolean, prices: number[], sz: number): void;
}

interface Pos {
  szi: number;
  entry: number;
  lev: number;
  cross: boolean;
}

interface Account {
  address: string;
  name: string;
  role: "whale" | "member";
  /** the vault a member belongs to, and its number there */
  vault: string | null;
  index: number;
  collateral: number;
  equity: number;
  /** the markets it trades, and what an order of its is about worth, USD */
  coins: string[];
  base: number;
  /** the position it likes to hold on each market, USD (negative: short): its orders pull the position back toward it */
  target: Map<string, number>;
  bias: number;
  lev: number;
  cross: boolean;
  gapMs: number;
  nextAt: number;
  pos: Map<string, Pos>;
  /** a liquidated account is funded again at this time */
  refundAt: number | null;
  /** what it traded since the desk started, newest first (the dossier's recent trades) */
  fills: BookFill[];
}

type PosView = XrayPosition;

type Stage = "waiting" | "in_flight" | "done" | "failed";

/** A dossier asked for: what is read of the account, and what each part has cost and waits for. */
interface Kept {
  address: string;
  askedMs: number;
  positions: Stage;
  fills: Stage;
  /** when the part that is in flight is read */
  positionsAt: number;
  fillsAt: number;
  book: DossierBook | null;
  fetchedMs: number;
  weight: number;
  retryMs: number | null;
  errors: string[];
  /** the dossier kept from an earlier read stays on screen while a refresh runs */
  fillsError: string | null;
}

/** What an account holds and did as a dossier shows it, taken at the moment of a read. */
interface DossierBook {
  value: number;
  positions: DossierPosition[];
  dexs: string[];
  fills: DossierFill[];
  fillsAll: number;
}

/** A spend of the request budget by a dossier: the weight reserved and when. */
interface Spend {
  t: number;
  w: number;
}

interface Profile {
  fetched: number;
  value: number;
  positions: PosView[];
}

/** An order of an account the scanner saw: its signed size, for the position it moves. */
interface Seen {
  coin: string;
  signed: number;
  rowId: number | null;
  t: number;
}

interface Tracked {
  address: string;
  profile: Profile | null;
  seen: Seen[];
  touched: number;
  activeUntil: number;
  /** the next read of this account is due at */
  dueAt: number;
}

type Priority = 0 | 1 | 2;

interface Order {
  coin: string;
  taker: Account;
  buy: boolean;
  usd: number;
  sz: number;
  px: number;
  prints: number;
  maker: Account | null;
  makerAddress: string;
  liquidation: boolean;
}

const ACCOUNTS: { name: string; equity: number; lev: number; cross: boolean; gap: number; base: number; bias: number; holds: [string, number][] }[] = [
  { name: "whale 1", equity: 3_200_000, lev: 8, cross: true, gap: 52_000, base: 1_400_000, bias: 0.15, holds: [["BTC", 18_000_000], ["ETH", -4_000_000]] },
  { name: "whale 2", equity: 1_100_000, lev: 8, cross: true, gap: 41_000, base: 900_000, bias: 0.3, holds: [["ETH", 9_000_000]] },
  { name: "whale 3", equity: 900_000, lev: 10, cross: false, gap: 36_000, base: 650_000, bias: 0.2, holds: [["HYPE", 6_000_000]] },
  { name: "whale 4", equity: 2_600_000, lev: 6, cross: true, gap: 58_000, base: 1_200_000, bias: -0.3, holds: [["BTC", -14_000_000], ["SOL", -2_000_000]] },
  { name: "whale 5", equity: 450_000, lev: 20, cross: false, gap: 33_000, base: 420_000, bias: 0, holds: [["SOL", 5_000_000]] },
  { name: "whale 6", equity: 1_200_000, lev: 8, cross: true, gap: 47_000, base: 700_000, bias: -0.2, holds: [["HYPE", -5_000_000], ["ETH", 3_000_000]] },
];

const MEMBERS: { equity: number; holds: [string, number][] }[] = [
  { equity: 40_000_000, holds: [["BTC", -9_000_000], ["ETH", 3_000_000]] },
  { equity: 40_000_000, holds: [["HYPE", -3_000_000], ["SOL", 1_500_000]] },
  { equity: 40_000_000, holds: [["SOL", -2_000_000], ["ETH", -2_500_000]] },
  { equity: 40_000_000, holds: [["BTC", 5_000_000], ["HYPE", 1_200_000]] },
];

/** The address the sandbox gives its i-th simulated account: obviously nobody's. */
const accountAddress = (kind: "c" | "d" | "e", i: number) => `0x${"0".repeat(36)}${kind}0${String(i).padStart(2, "0")}`.slice(0, 42);

export const signedOf = (buy: boolean, sz: number) => (buy ? sz : -sz);

/** What an account did with its position: the desk's own classification (hl-engines xray::classify). */
export function classify(before: number, after: number, eps = EPS): XrayIntent | null {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
  if (Math.abs(after - before) <= eps) return null;
  if (Math.abs(before) <= eps) return after > 0 ? "open_long" : "open_short";
  if (Math.abs(after) <= eps) return before > 0 ? "close_long" : "close_short";
  if (before > 0 !== after > 0) return "flip";
  if (Math.abs(after) > Math.abs(before)) return before > 0 ? "add_long" : "add_short";
  return before > 0 ? "close_long" : "close_short";
}

const shortOf = (address: string) => `${address.slice(0, 6)}..${address.slice(-4)}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class SimXray {
  config: XrayConfig = { ...DEFAULT_CONFIG, watch: [], scan_markets: [...DEFAULT_CONFIG.scan_markets] };
  readonly accounts: Account[] = [];
  readonly tracked = new Map<string, Tracked>();
  rows: XrayRow[] = [];
  private rnd: () => number;
  private nextRow = 1;
  private labels = new Map<string, string>();
  private members = new Map<string, { vault: string; index: number }>();
  private queue = new Map<string, { priority: Priority; at: number }>();
  private vaultQueue: { address: string; at: number }[] = [];
  private inFlight: { kind: "account" | "vault"; address: string; doneAt: number } | null = null;
  private sends: number[] = [];
  private lastSend = -Infinity;
  private pausedUntil: number | null = null;
  private stats = { reads: 0, vault_reads: 0, rate_limited: 0, errors: 0, dropped_queue: 0, last_error: null as string | null };
  private dirty = true;
  private lastPush = -Infinity;
  private lastTtl = 0;
  private anonymous = 0;
  /** when a vault read failed: it is not asked again for a while */
  private vaultFailed = new Map<string, number>();
  /** the dossiers asked for, the newest last */
  private kept: Kept[] = [];
  /** what the dossiers have spent of the request budget in the last minute (the scanner's own reads are `sends`) */
  private spends: Spend[] = [];
  /** the `{"t": "dossier"}` pushes made since the host last took them */
  private pushes: Record<string, unknown>[] = [];
  /** the scanner stands back until this time: a dossier waits for room in the budget */
  private yieldUntil = 0;
  /** the made-up part of the account books, made once from each address */
  private extras = new Map<string, { positions: ReturnType<typeof syntheticPositions>; fills: BookFill[]; idle: number; flat: number | null }>();
  /** what the accounts the scanner does not simulate (the anonymous makers) traded since the desk started */
  private anonymousFills = new Map<string, BookFill[]>();
  /** a test hook: the dossiers' reads fail */
  private dossiersFail = false;
  /** the rows that are liquidations: the account's own fills say so ("Liquidated Cross Long") when the scanner reads them */
  private liquidated = new Set<number>();
  /** an account that is losing margin until it is liquidated, and the loss a millisecond */
  private squeeze: { address: string; until: number; at: number; rate: number } | null = null;
  private nextSqueeze: number;
  /** its own stream of numbers: the scene before the first squeeze is the one it always was */
  private squeezeRnd: () => number;

  private host: XrayHost;

  constructor(host: XrayHost, seed: number) {
    this.host = host;
    this.rnd = mulberry32(seed ^ 0x7a11e7);
    const now = host.now();
    this.squeezeRnd = mulberry32(seed ^ 0x5e3e2e);
    this.nextSqueeze = now + 600_000 + Math.floor(this.squeezeRnd() * 240_000);
    ACCOUNTS.forEach((def, i) => this.accounts.push(this.account(def.name, "whale", accountAddress("c", i + 1), i, def.equity, def.lev, def.cross, def.gap, def.base, def.bias, def.holds, now)));
    MEMBERS.forEach((def, i) => this.accounts.push(this.account(`member ${i + 1}`, "member", accountAddress("d", i + 1), i + 1, def.equity, 5, true, 150_000, 250_000, 0, def.holds, now, HLP_VAULT)));
  }

  private account(name: string, role: Account["role"], address: string, index: number, equity: number, lev: number, cross: boolean, gap: number, base: number, bias: number, holds: [string, number][], now: number, vault: string | null = null): Account {
    const pos = new Map<string, Pos>();
    for (const [coin, usd] of holds) {
      const quote = this.host.quote(coin);
      if (!quote) continue;
      // entered a little away from the price now, so the account is a little up or down
      const entry = Number((quote.mid * (1 + (this.rnd() - 0.5) * 0.006)).toFixed(Math.max(0, Math.round(-Math.log10(quote.tick)))));
      pos.set(coin, { szi: Number((usd / quote.mid).toFixed(quote.szDecimals)), entry, lev, cross });
    }
    const coins = [...new Set([...holds.map(([coin]) => coin)])];
    const target = new Map(holds);
    return { address, name, role, vault, index, collateral: equity, equity, coins, base, target, bias, lev, cross, gapMs: gap, nextAt: now + Math.floor(this.rnd() * gap), pos, refundAt: null, fills: [] };
  }

  // the accounts

  private value(account: Account): number {
    let value = account.collateral;
    for (const [coin, pos] of account.pos) {
      const quote = this.host.quote(coin);
      if (quote) value += (quote.mid - pos.entry) * pos.szi;
    }
    return value;
  }

  private mmr(quote: XrayQuote): number {
    return 0.5 / quote.maxLeverage;
  }

  /** The price at which a position of an account is liquidated now: the cross margin of the account or the isolated margin of the position. */
  private liquidationPx(account: Account, coin: string): number | null {
    const pos = account.pos.get(coin);
    const quote = this.host.quote(coin);
    if (!pos || !quote) return null;
    if (!pos.cross) {
      const margin = (Math.abs(pos.szi) * pos.entry) / pos.lev;
      const px = pos.entry - (Math.sign(pos.szi) * (margin - Math.abs(pos.szi) * pos.entry * this.mmr(quote))) / Math.abs(pos.szi);
      return px > 0 ? px : null;
    }
    let maintenance = 0;
    for (const [other, p] of account.pos) {
      const q = this.host.quote(other);
      if (q) maintenance += Math.abs(p.szi) * q.mid * this.mmr(q);
    }
    const px = quote.mid - (this.value(account) - maintenance) / pos.szi;
    return px > 0 ? px : null;
  }

  private profileOf(account: Account, now: number): Profile {
    const positions: PosView[] = [];
    for (const [coin, pos] of account.pos) {
      const quote = this.host.quote(coin);
      if (!quote || Math.abs(pos.szi) < EPS) continue;
      positions.push({ coin, szi: pos.szi, entry_px: pos.entry, position_value: Math.abs(pos.szi) * quote.mid, liquidation_px: this.liquidationPx(account, coin), leverage: pos.lev, cross: pos.cross, unrealized_pnl: (quote.mid - pos.entry) * pos.szi });
    }
    return { fetched: now, value: this.value(account), positions };
  }

  /** Moves a position by `delta` (signed) at `px`: the part that reduces it is realized, a flip enters again at `px`. */
  private apply(account: Account, coin: string, delta: number, px: number, lot: number) {
    const pos = account.pos.get(coin);
    const before = pos?.szi ?? 0;
    const after = Number((before + delta).toFixed(8));
    if (pos && before !== 0 && Math.sign(delta) !== Math.sign(before)) {
      account.collateral += (px - pos.entry) * Math.min(Math.abs(delta), Math.abs(before)) * Math.sign(before);
    }
    if (Math.abs(after) < lot / 2) {
      account.pos.delete(coin);
      return;
    }
    if (!pos) account.pos.set(coin, { szi: after, entry: px, lev: account.lev, cross: account.cross });
    else if (Math.sign(before) !== Math.sign(after)) Object.assign(pos, { szi: after, entry: px });
    else {
      if (Math.abs(after) > Math.abs(before)) pos.entry = (pos.entry * Math.abs(before) + px * Math.abs(delta)) / Math.abs(after);
      pos.szi = after;
    }
  }

  // orders

  private coinsOf(account: Account): string[] {
    return account.coins.filter((coin) => this.host.quote(coin) !== null);
  }

  /**
   * What an account does next: a size and a side on one of its markets, or nothing. An order is about
   * the size the account likes to trade; the position drifts around the one it likes to hold, so a
   * large position stays large and a small one is built up again.
   */
  private decide(account: Account): { coin: string; delta: number } | null {
    const coins = this.coinsOf(account);
    if (coins.length === 0) return null;
    const coin = coins[Math.floor(this.rnd() * coins.length)];
    const quote = this.host.quote(coin)!;
    const pos = account.pos.get(coin);
    const usd = account.base * (0.35 + 1.65 * this.rnd() * this.rnd());
    const sz = Math.max(quote.lot, Number((usd / quote.mid).toFixed(quote.szDecimals)));
    const wanted = account.target.get(coin) ?? 0;
    if (!pos) {
      const long = wanted !== 0 && this.rnd() < 0.8 ? wanted > 0 : this.rnd() < 0.5 + account.bias;
      return { coin, delta: long ? sz : -sz };
    }
    const side = Math.sign(pos.szi);
    const held = Math.abs(pos.szi) * quote.mid;
    // the account's notional stays within what its margin carries
    let notional = 0;
    for (const [other, p] of account.pos) notional += Math.abs(p.szi) * (this.host.quote(other)?.mid ?? 0);
    const room = this.value(account) * account.lev * 0.8 - notional;
    const goal = Math.abs(wanted);
    const addAt = goal > 0 ? (held < goal * 0.8 ? 0.6 : held > goal * 1.2 ? 0.2 : 0.4) : 0.4;
    const roll = this.rnd();
    if (roll < addAt) return room > usd ? { coin, delta: side * sz } : null;
    if (roll < addAt + 0.45) {
      // a small position is closed whole now and then, a large one is trimmed
      const part = Math.abs(pos.szi) <= sz * 1.2 ? Math.abs(pos.szi) : sz;
      return { coin, delta: -side * Math.max(quote.lot, Number(part.toFixed(quote.szDecimals))) };
    }
    if (roll < addAt + 0.5 && Math.abs(pos.szi) <= sz * 3 && room > usd) return { coin, delta: -side * (Math.abs(pos.szi) + sz) };
    return null;
  }

  /** The vault member that takes the other side of an order, or none (the other side is an account the scanner does not know). */
  private counterparty(coin: string, exclude: Account): Account | null {
    const members = this.accounts.filter((a) => a.role === "member" && a !== exclude && (a.pos.has(coin) || this.rnd() < 0.5));
    if (members.length === 0 || this.rnd() < 0.3) return null;
    return members[Math.floor(this.rnd() * members.length)];
  }

  /** An order lands: the positions of its taker and its maker, the tape, and the scanner's view of it. */
  private fire(account: Account, coin: string, delta: number, liquidation: boolean, now: number) {
    const quote = this.host.quote(coin);
    if (!quote || Math.abs(delta) < EPS) return;
    const buy = delta > 0;
    const sz = Math.abs(delta);
    const usdAt = sz * quote.mid;
    const prints = Math.max(1, Math.min(6, Math.ceil(usdAt / (quote.depthUsd * 0.8))));
    const prices = Array.from({ length: prints }, (_, i) => Number((buy ? quote.ask + i * quote.tick : quote.bid - i * quote.tick).toFixed(Math.max(0, Math.round(-Math.log10(quote.tick))))));
    const px = prices.reduce((sum, p) => sum + p, 0) / prices.length;
    // what the trade is in the account's own books, taken before the positions move
    this.remember(account.address, this.fillOf(account.pos.get(coin), coin, delta, px, true, now, liquidation ? account.cross : null));
    this.apply(account, coin, delta, px, quote.lot);
    const maker = this.counterparty(coin, account);
    const makerAddress = maker ? maker.address : `0x${"0".repeat(36)}e0${String(++this.anonymous % 100).padStart(2, "0")}`.slice(0, 42);
    this.remember(makerAddress, this.fillOf(maker?.pos.get(coin), coin, -delta, px, false, now, null));
    if (maker) this.apply(maker, coin, -delta, px, quote.lot);
    this.host.tape(coin, buy, prices, sz);
    this.scanned({ coin, taker: account, buy, usd: sz * px, sz, px, prints, maker, makerAddress, liquidation }, now);
    this.dirty = true;
  }

  // the scanner

  /** An account the user follows: on the watch list, or a member of a vault on it. */
  private watched(address: string): boolean {
    return this.members.has(address.toLowerCase()) || this.config.watch.some((w) => same(w.address, address));
  }

  private followed(coin: string): boolean {
    return this.config.enabled && (this.host.selected() === coin || this.config.scan_markets.includes(coin));
  }

  private tagOf(address: string, tracked: Tracked | undefined): string | null {
    const label = this.labels.get(address.toLowerCase());
    if (label) return label;
    const profile = tracked?.profile;
    if (profile && (profile.value >= this.config.min_position_usd || profile.positions.some((p) => p.position_value >= this.config.min_position_usd))) return "whale";
    return null;
  }

  private estimate(tracked: Tracked | undefined, coin: string, now: number): number | null {
    const profile = tracked?.profile;
    if (!tracked || !profile || now - profile.fetched > ESTIMATE_MAX_AGE_MS) return null;
    const read = profile.positions.find((p) => p.coin === coin)?.szi ?? 0;
    // the prints seen since the read, this order's own not among them yet
    const drift = tracked.seen.filter((s) => s.coin === coin).reduce((sum, s) => sum + s.signed, 0);
    return read + drift;
  }

  /** The prints of an order reach the scanner: every tracked party's position moves with them, a large one makes a row. */
  private scanned(order: Order, now: number) {
    if (!this.followed(order.coin)) return;
    this.alertPrints(order);
    const signed = signedOf(order.buy, order.sz);
    const taker = order.taker.address.toLowerCase();
    const known = this.tracked.get(taker);
    const makerKnown = this.tracked.get(order.makerAddress.toLowerCase());
    // the row first (its estimate leaves this order's own prints out), then the drift of both parties
    const watched = this.watched(taker);
    const large = order.usd >= this.config.min_print_usd;
    let rowId: number | null = null;
    if (large || (watched && order.usd >= WATCHED_MIN_USD)) {
      const before = this.estimate(known, order.coin, now);
      const quote = this.host.quote(order.coin)!;
      const row: XrayRow = {
        id: this.nextRow++,
        source: "print",
        coin: order.coin,
        display: quote.name,
        t_ms: now,
        seen_ms: now,
        buy: order.buy,
        px: order.px,
        sz: order.sz,
        usd: order.usd,
        prints: order.prints,
        taker: order.taker.address,
        taker_short: shortOf(order.taker.address),
        tag: this.tagOf(taker, known),
        maker: order.makerAddress,
        maker_usd: order.usd,
        intent: before === null ? null : classify(before, before + signed),
        intent_label: null,
        confirmed: false,
        before_szi: before,
        after_szi: before === null ? null : before + signed,
      };
      row.intent_label = row.intent ? LABELS[row.intent] : null;
      this.pushRow(row);
      rowId = row.id;
      const entry = this.tracked.get(taker) ?? this.track(taker, now);
      entry.touched = now;
      entry.activeUntil = now + 600_000;
      this.enqueue(taker, entry.profile || watched ? 0 : 1, now + CONFIRM_AFTER_MS);
    }
    if (order.liquidation && rowId !== null) this.liquidated.add(rowId);
    if (known || rowId !== null) this.tracked.get(taker)?.seen.push({ coin: order.coin, signed, rowId, t: now });
    if (makerKnown) makerKnown.seen.push({ coin: order.coin, signed: -signed, rowId: null, t: now });
  }

  private pushRow(row: XrayRow) {
    this.rows.push(row);
    if (this.rows.length > ROWS_KEEP) this.rows.shift();
    this.dirty = true;
  }

  private track(address: string, now: number): Tracked {
    const entry: Tracked = { address, profile: null, seen: [], touched: now, activeUntil: 0, dueAt: now };
    this.tracked.set(address.toLowerCase(), entry);
    return entry;
  }

  private enqueue(address: string, priority: Priority, at: number) {
    const key = address.toLowerCase();
    const queued = this.queue.get(key);
    if (queued && queued.priority <= priority) return;
    this.queue.set(key, { priority, at });
  }

  private ttlOf(entry: Tracked, now: number): number {
    if (this.watched(entry.address)) return TTL_WATCHED_MS;
    if (entry.activeUntil > now) return TTL_ACTIVE_MS;
    const profile = entry.profile;
    const large = profile && (profile.value >= this.config.min_position_usd || profile.positions.some((p) => p.position_value >= this.config.min_position_usd));
    return large ? TTL_WHALE_MS : TTL_SMALL_MS;
  }

  /** The reads that are due, queued; once a second is enough. */
  private due(now: number) {
    for (const entry of this.tracked.values()) {
      if (entry.profile && now - entry.profile.fetched >= this.ttlOf(entry, now)) this.enqueue(entry.address, 2, now);
    }
    for (const watch of this.config.watch) {
      if (watch.kind === "vault") {
        const known = this.members.size > 0 && [...this.members.values()].some((m) => same(m.vault, watch.address));
        const queued = this.vaultQueue.some((v) => same(v.address, watch.address));
        const failed = this.vaultFailed.get(watch.address.toLowerCase());
        if (!known && !queued && !(failed !== undefined && now - failed < 300_000) && !(this.inFlight?.kind === "vault" && same(this.inFlight.address, watch.address))) this.vaultQueue.push({ address: watch.address, at: now });
      } else if (!this.tracked.has(watch.address.toLowerCase())) {
        this.track(watch.address.toLowerCase(), now);
        this.enqueue(watch.address, 0, now);
      }
    }
  }

  private spacing(): number {
    return 60_000 / (this.config.budget_per_min / WEIGHT_PER_READ);
  }

  private usedLastMinute(now: number): number {
    this.sends = this.sends.filter((t) => now - t < 60_000);
    this.spends = this.spends.filter((s) => now - s.t < 60_000);
    return this.sends.length * WEIGHT_PER_READ + this.spends.reduce((sum, s) => sum + s.w, 0);
  }

  private nextRead(now: number): { kind: "account" | "vault"; address: string } | null {
    let best: { address: string; priority: Priority; at: number } | null = null;
    for (const [address, item] of this.queue) {
      if (item.at > now) continue;
      if (!best || item.priority < best.priority || (item.priority === best.priority && item.at < best.at)) best = { address, priority: item.priority, at: item.at };
    }
    if (best) return { kind: "account", address: best.address };
    const vault = this.vaultQueue.find((v) => v.at <= now);
    return vault ? { kind: "vault", address: vault.address } : null;
  }

  private tickScanner(now: number) {
    if (this.inFlight && now >= this.inFlight.doneAt) {
      const done = this.inFlight;
      this.inFlight = null;
      if (done.kind === "vault") this.finishVault(done.address, now);
      else this.finishRead(done.address, now);
    }
    if (!this.config.enabled || this.inFlight || (this.pausedUntil !== null && now < this.pausedUntil)) return;
    if (this.pausedUntil !== null) this.pausedUntil = null;
    if (now < this.yieldUntil) return;
    if (now - this.lastSend < this.spacing()) return;
    if (this.usedLastMinute(now) + WEIGHT_PER_READ > this.config.budget_per_min) return;
    const next = this.nextRead(now);
    if (!next) return;
    if (next.kind === "vault") this.vaultQueue = this.vaultQueue.filter((v) => !same(v.address, next.address));
    else this.queue.delete(next.address.toLowerCase());
    this.sends.push(now);
    this.lastSend = now;
    this.inFlight = { kind: next.kind, address: next.address, doneAt: now + READ_MS };
    this.dirty = true;
  }

  private finishVault(address: string, now: number) {
    this.stats.vault_reads += 1;
    const members = this.accounts.filter((a) => a.role === "member" && a.vault && same(a.vault, address));
    const entry = this.config.watch.find((w) => same(w.address, address));
    if (members.length === 0) {
      this.stats.errors += 1;
      this.stats.last_error = `vaultDetails ${shortOf(address)}: no such vault, or it has no member accounts`;
      this.vaultFailed.set(address.toLowerCase(), now);
      this.dirty = true;
      return;
    }
    const name = entry?.label || "vault";
    for (const member of members) {
      this.members.set(member.address.toLowerCase(), { vault: address.toLowerCase(), index: member.index });
      this.labels.set(member.address.toLowerCase(), `${name} · ${member.index}`);
      const tracked = this.tracked.get(member.address.toLowerCase()) ?? this.track(member.address, now);
      this.enqueue(tracked.address, 0, now);
    }
    this.dirty = true;
  }

  private finishRead(address: string, now: number) {
    this.stats.reads += 1;
    const key = address.toLowerCase();
    const tracked = this.tracked.get(key) ?? this.track(key, now);
    const account = this.accounts.find((a) => same(a.address, address));
    const previous = tracked.profile;
    const profile: Profile = account ? this.profileOf(account, now) : { fetched: now, value: 0, positions: [] };
    const watched = this.watched(address);
    const read = (coin: string) => profile.positions.find((p) => p.coin === coin)?.szi ?? 0;
    // the rows of this account that were estimated are measured against the read: where the position stood after each order
    for (const row of this.rows) {
      if (row.confirmed || row.source !== "print" || !same(row.taker, address)) continue;
      const at = tracked.seen.findIndex((s) => s.rowId === row.id);
      if (at < 0) continue;
      const own = tracked.seen[at];
      const later = tracked.seen.slice(at + 1).filter((s) => s.coin === row.coin).reduce((sum, s) => sum + s.signed, 0);
      const after = read(row.coin) - later;
      const before = after - own.signed;
      let intent = classify(before, after);
      // the account's own fills say when an order was a liquidation ("Liquidated Cross Long")
      if (intent && this.liquidated.has(row.id)) intent = "liquidation";
      Object.assign(row, { before_szi: before, after_szi: after, intent, intent_label: intent ? LABELS[intent] : null, confirmed: true, tag: this.tagOf(key, { ...tracked, profile }) });
    }
    // a watched account's position that moved without a print the scanner saw: a row of its own
    if (watched && previous) {
      const coins = new Set([...previous.positions.map((p) => p.coin), ...profile.positions.map((p) => p.coin)]);
      for (const coin of coins) {
        const seen = tracked.seen.filter((s) => s.coin === coin).reduce((sum, s) => sum + s.signed, 0);
        const was = previous.positions.find((p) => p.coin === coin)?.szi ?? 0;
        const before = was + seen;
        const after = read(coin);
        const quote = this.host.quote(coin);
        if (!quote || Math.abs(after - before) * quote.mid < WATCHED_MIN_USD) continue;
        const intent = classify(before, after);
        this.pushRow({
          id: this.nextRow++,
          source: "read",
          coin,
          display: quote.name,
          t_ms: now,
          seen_ms: now,
          buy: after > before,
          px: quote.mid,
          sz: Math.abs(after - before),
          usd: Math.abs(after - before) * quote.mid,
          prints: 0,
          taker: address,
          taker_short: shortOf(address),
          tag: this.tagOf(key, { ...tracked, profile }),
          maker: null,
          maker_usd: 0,
          intent,
          intent_label: intent ? LABELS[intent] : null,
          confirmed: true,
          before_szi: before,
          after_szi: after,
        });
      }
    }
    tracked.profile = profile;
    tracked.seen = [];
    tracked.touched = now;
    this.dirty = true;
  }

  // the simulated accounts, once per tick

  /** One tick of the simulated clock. */
  step() {
    const now = this.host.now();
    if (!this.host.live()) return;
    for (const account of this.accounts) {
      if (account.refundAt !== null && now >= account.refundAt) {
        // a liquidated account is funded again, so the scene goes on
        account.collateral = account.equity;
        account.refundAt = null;
        account.nextAt = now;
      }
      if (account.refundAt !== null) continue;
      this.liquidate(account, now);
      if (now >= account.nextAt) {
        account.nextAt = now + Math.floor(account.gapMs * (0.5 + this.rnd()));
        // an account that is losing its margin does not trade
        const move = this.squeeze?.address === account.address ? null : this.decide(account);
        if (move) this.fire(account, move.coin, move.delta, false, now);
      }
    }
    this.squeezeStep(now);
    if (now - this.lastTtl >= 1_000) {
      this.lastTtl = now;
      this.due(now);
    }
    this.tickScanner(now);
    this.tickDossiers(now);
  }

  /** What a cross account has left above its maintenance margin, USD: the loss it can take before its first position is liquidated. */
  private headroom(account: Account): number {
    let maintenance = 0;
    for (const [coin, pos] of account.pos) {
      const quote = this.host.quote(coin);
      if (quote) maintenance += Math.abs(pos.szi) * quote.mid * this.mmr(quote);
    }
    return this.value(account) - maintenance;
  }

  private squeezeStep(now: number) {
    const squeeze = this.squeeze;
    if (squeeze === null) {
      if (now >= this.nextSqueeze) this.squeezeNow();
      return;
    }
    const account = this.accounts.find((a) => same(a.address, squeeze.address));
    if (!account || account.pos.size === 0 || account.refundAt !== null || now >= squeeze.until) {
      this.squeeze = null;
      this.nextSqueeze = now + 480_000 + Math.floor(this.squeezeRnd() * 360_000);
      return;
    }
    account.collateral -= squeeze.rate * Math.max(0, now - squeeze.at);
    squeeze.at = now;
  }

  /** A position the price reached the liquidation price of is closed by a liquidation: a vault member takes the other side. */
  private liquidate(account: Account, now: number) {
    for (const coin of [...account.pos.keys()]) {
      const quote = this.host.quote(coin);
      const pos = account.pos.get(coin);
      const liq = this.liquidationPx(account, coin);
      if (!quote || !pos || liq === null) continue;
      if (pos.szi > 0 ? quote.mid > liq : quote.mid < liq) continue;
      this.fire(account, coin, -pos.szi, true, now);
      // what is left of the margin after the loss
      account.collateral = Math.max(0, account.collateral);
      if (account.pos.size === 0) account.refundAt = now + 180_000;
    }
  }

  // the view

  /** The liquidation zones of a market now (for the rules); none for a market the desk cannot quote. */
  zonesAt(coin: string): XrayMagnet[] {
    const quote = this.host.quote(coin);
    return quote && quote.mid > 0 ? this.zones(coin, quote.mid, this.host.now()) : [];
  }

  private zones(coin: string, mid: number, now: number): XrayMagnet[] {
    if (!(mid > 0)) return [];
    const points: { px: number; notional: number; long: boolean; address: string }[] = [];
    for (const entry of this.tracked.values()) {
      const profile = entry.profile;
      if (!profile || now - profile.fetched > MAGNET_MAX_AGE_MS) continue;
      const pos = profile.positions.find((p) => p.coin === coin);
      const liq = pos?.liquidation_px ?? null;
      if (!pos || liq === null) continue;
      const long = pos.szi > 0;
      if ((long && liq >= mid) || (!long && liq <= mid)) continue;
      if (Math.abs((liq / mid - 1) * 10_000) > MAGNET_RANGE_BPS) continue;
      points.push({ px: liq, notional: Math.abs(pos.szi * mid), long, address: entry.address });
    }
    points.sort((a, b) => a.px - b.px);
    const gap = (mid * MAGNET_GAP_BPS) / 10_000;
    const zones: { zone: XrayMagnet; wallets: Set<string>; weighted: number }[] = [];
    for (const point of points) {
      const side = point.long ? "long" : "short";
      const last = zones[zones.length - 1];
      if (last && last.zone.side === side && point.px - last.zone.hi <= gap) {
        last.zone.hi = point.px;
        last.zone.notional_usd += point.notional;
        last.weighted += point.px * point.notional;
        last.wallets.add(point.address);
      } else zones.push({ zone: { side, lo: point.px, hi: point.px, px: point.px, notional_usd: point.notional, wallets: 0, distance_bps: 0 }, wallets: new Set([point.address]), weighted: point.px * point.notional });
    }
    const made = zones.map(({ zone, wallets, weighted }) => ({ ...zone, px: weighted / zone.notional_usd, wallets: wallets.size, distance_bps: (weighted / zone.notional_usd / mid - 1) * 10_000 }));
    made.sort((a, b) => b.notional_usd - a.notional_usd);
    return made.slice(0, MAGNETS_MAX).sort((a, b) => a.px - b.px);
  }

  private whales(coin: string, now: number): XrayWhale[] {
    const views: XrayWhale[] = [];
    for (const entry of this.tracked.values()) {
      const key = entry.address.toLowerCase();
      const label = this.labels.get(key) ?? null;
      const profile = entry.profile;
      const largest = profile ? profile.positions.reduce((best, p) => Math.max(best, p.position_value), 0) : 0;
      const watch = this.config.watch.find((w) => same(w.address, key));
      const member = this.members.get(key);
      if (!watch && !member && largest < this.config.min_position_usd) continue;
      views.push({
        address: entry.address,
        label,
        kind: watch ? watch.kind : null,
        vault: member ? member.vault : null,
        account_value: profile ? profile.value : null,
        read_ms: profile ? profile.fetched : null,
        positions: profile ? profile.positions.length : 0,
        largest_usd: largest,
        position: profile?.positions.find((p) => p.coin === coin) ?? null,
      });
    }
    for (const watch of this.config.watch) {
      if (!views.some((v) => same(v.address, watch.address))) {
        views.push({ address: watch.address, label: this.labels.get(watch.address.toLowerCase()) ?? null, kind: watch.kind, vault: null, account_value: null, read_ms: null, positions: 0, largest_usd: 0, position: null });
      }
    }
    const placed = (v: XrayWhale) => Math.abs(v.position?.position_value ?? 0);
    views.sort((a, b) => Number(b.kind !== null || b.vault !== null) - Number(a.kind !== null || a.vault !== null) || placed(b) - placed(a) || b.largest_usd - a.largest_usd);
    void now;
    return views.slice(0, WHALES_SENT);
  }

  private status(now: number): XrayStatus {
    return {
      enabled: this.config.enabled,
      budget_per_min: this.config.budget_per_min,
      used_last_min: this.usedLastMinute(now),
      weight_per_read: WEIGHT_PER_READ,
      queue: this.queue.size + this.vaultQueue.length,
      profiles: [...this.tracked.values()].filter((t) => t.profile !== null).length,
      in_flight: this.inFlight !== null,
      paused_until: this.pausedUntil !== null && this.pausedUntil > now ? this.pausedUntil : null,
      stats: { ...this.stats },
    };
  }

  /** The scan markets that are followed: perps this desk lists. */
  private scanMarkets(): string[] {
    return this.config.enabled ? this.config.scan_markets.filter((coin) => this.host.quote(coin) !== null) : [];
  }

  /** `{"t": "xray"}` and `GET /api/xray`. */
  message(network: Network = "mainnet"): Xray & { t: "xray" } {
    const now = this.host.now();
    const coin = this.host.selected();
    const quote = this.host.quote(coin);
    const mid = quote && quote.mid > 0 ? quote.mid : null;
    this.dirty = false;
    this.lastPush = now;
    return {
      t: "xray",
      coin,
      mid,
      network,
      note: null,
      rows: [...this.rows].reverse().slice(0, ROWS_SENT).map((row) => ({ ...row })),
      magnets: mid ? this.zones(coin, mid, now) : [],
      whales: this.whales(coin, now),
      status: this.status(now),
      config: { ...this.config, watch: this.config.watch.map((w) => ({ ...w })), scan_markets: [...this.config.scan_markets] },
      scan_markets: this.scanMarkets(),
    };
  }

  /** Whether a push is due: on change at most twice a second, and at least every 5 seconds. */
  pushDue(): boolean {
    const now = this.host.now();
    if (now - this.lastPush < 500) return false;
    return this.dirty || now - this.lastPush >= 5_000;
  }

  // the routes

  /** `POST /api/xray/config`: the whole settings object, checked as the desk checks it. */
  configure(body: Record<string, unknown>): { config: XrayConfig } {
    const given = { ...DEFAULT_CONFIG, ...body } as Record<string, unknown>;
    const money = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : NaN);
    const minPrint = money(given.min_print_usd);
    const minPosition = money(given.min_position_usd);
    const budget = money(given.budget_per_min);
    if (!(minPrint >= MIN_PRINT_FLOOR_USD)) this.host.refuse("the print size to look into is at least $1,000");
    if (!(minPosition >= MIN_POSITION_FLOOR_USD)) this.host.refuse("the whale position size is at least $10,000");
    if (!Number.isInteger(budget) || budget < MIN_BUDGET || budget > MAX_BUDGET) this.host.refuse(`the X-Ray budget is ${MIN_BUDGET}..=${MAX_BUDGET} weight a minute (Hyperliquid allows 1,200 per IP, shared with trading)`);
    const watch: XrayWatchEntry[] = [];
    const list = Array.isArray(given.watch) ? given.watch : [];
    if (list.length > WATCH_CAP) this.host.refuse(`at most ${WATCH_CAP} watched wallets`);
    for (const raw of list as Record<string, unknown>[]) {
      const address = typeof raw?.address === "string" ? raw.address.trim().toLowerCase() : "";
      if (!isAddress(address)) this.host.refuse(`${String(raw?.address)} is not an address: an address is 0x and 40 hex digits`);
      if (watch.some((w) => w.address === address)) this.host.refuse(`${address} is listed twice`);
      watch.push({ address, label: typeof raw.label === "string" ? raw.label.trim().slice(0, 32) : "", kind: raw.kind === "vault" ? "vault" : "whale", added_ms: typeof raw.added_ms === "number" ? raw.added_ms : this.host.now(), alert_next: raw.alert_next === true });
    }
    const scan = (Array.isArray(given.scan_markets) ? given.scan_markets : []).filter((coin): coin is string => typeof coin === "string" && coin.trim() !== "").filter((coin, i, all) => all.indexOf(coin) === i);
    if (scan.length > SCAN_MARKETS_CAP) this.host.refuse(`at most ${SCAN_MARKETS_CAP} scan markets`);
    this.config = { enabled: given.enabled !== false, min_print_usd: minPrint, min_position_usd: minPosition, budget_per_min: budget, watch, scan_markets: scan };
    this.relabel();
    this.dirty = true;
    return { config: this.config };
  }

  /** `POST /api/xray/watch`: adds (or changes) a watched wallet or vault, or takes it off. */
  watch(body: Record<string, unknown>): { config: XrayConfig } {
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!isAddress(address)) this.host.refuse(`${address || "(empty)"} is not an address: an address is 0x and 40 hex digits`);
    const key = address.toLowerCase();
    const watch = this.config.watch.map((w) => ({ ...w }));
    if (body.remove === true) {
      const left = watch.filter((w) => w.address !== key);
      if (left.length === watch.length) this.host.refuse(`${key} is not on the watch list`);
      return this.configure({ ...this.config, watch: left });
    }
    const kind: XrayWatchKind = body.kind === "vault" ? "vault" : "whale";
    const label = typeof body.label === "string" ? body.label : "";
    const found = watch.find((w) => w.address === key);
    if (found) Object.assign(found, { label: label.trim().slice(0, 32), kind });
    else watch.push({ address: key, label: label.trim().slice(0, 32), kind, added_ms: this.host.now(), alert_next: false });
    return this.configure({ ...this.config, watch });
  }

  /** The labels follow the watch list; the members of a vault no longer watched go with it. A watched account is read at once, a vault through its details. */
  private relabel() {
    const now = this.host.now();
    const watching = new Set(this.config.watch.map((w) => w.address));
    for (const [address, member] of [...this.members]) if (!watching.has(member.vault)) this.members.delete(address);
    this.labels.clear();
    for (const watch of this.config.watch) if (watch.label) this.labels.set(watch.address, watch.label);
    for (const [address, member] of this.members) {
      const vault = this.config.watch.find((w) => w.address === member.vault);
      this.labels.set(address, `${vault?.label || "vault"} · ${member.index}`);
    }
    for (const watch of this.config.watch) {
      if (watch.kind === "whale") {
        if (!this.tracked.has(watch.address)) this.track(watch.address, now);
        this.enqueue(watch.address, 0, now);
      } else {
        this.vaultFailed.delete(watch.address);
        if (![...this.members.values()].some((m) => m.vault === watch.address) && !this.vaultQueue.some((v) => v.address === watch.address)) this.vaultQueue.push({ address: watch.address, at: now });
      }
    }
    for (const address of [...this.queue.keys()]) if (!this.tracked.has(address)) this.queue.delete(address);
  }

  // the dossier of an account (POST /api/xray/dossier, POST /api/xray/alert-next)

  private fillOf(pos: Pos | undefined, coin: string, delta: number, px: number, taker: boolean, now: number, liquidated: boolean | null): BookFill {
    const before = pos?.szi ?? 0;
    const after = before + delta;
    const quote = this.host.quote(coin);
    const reduced = before !== 0 && Math.sign(delta) !== Math.sign(before) ? Math.min(Math.abs(delta), Math.abs(before)) : 0;
    const intent = classify(before, after);
    const dir =
      liquidated !== null
        ? `Liquidated ${liquidated ? "Cross" : "Isolated"} ${before > 0 ? "Long" : "Short"}`
        : intent === "flip"
          ? before > 0
            ? "Long > Short"
            : "Short > Long"
          : intent === "open_long" || intent === "add_long"
            ? "Open Long"
            : intent === "open_short" || intent === "add_short"
              ? "Open Short"
              : intent === "close_long"
                ? "Close Long"
                : intent === "close_short"
                  ? "Close Short"
                  : "";
    const sz = Math.abs(delta);
    return {
      t_ms: now,
      coin,
      side: delta > 0 ? "buy" : "sell",
      dir,
      px,
      sz: quote ? Number(sz.toFixed(quote.szDecimals)) : sz,
      closed_pnl: pos && reduced > 0 ? Number(((px - pos.entry) * reduced * Math.sign(before)).toFixed(2)) : 0,
      fee: Number((sz * px * (taker ? 0.00045 : 0.00015)).toFixed(4)),
      taker,
    };
  }

  /** What an order did to an address's books, newest first. */
  private remember(address: string, fill: BookFill) {
    const account = this.accounts.find((a) => same(a.address, address));
    const list = account ? account.fills : (this.anonymousFills.get(address.toLowerCase()) ?? []);
    list.unshift(fill);
    if (list.length > FILLS_RECORDED) list.length = FILLS_RECORDED;
    if (!account) this.anonymousFills.set(address.toLowerCase(), list);
  }

  /** The prints of an order make one alert for each account that asked for it (the flag clears itself), on a market X-Ray follows. */
  private alertPrints(order: Order) {
    if (!this.config.watch.some((w) => w.alert_next)) return;
    const quote = this.host.quote(order.coin);
    if (!quote) return;
    const px = String(Number(order.px.toFixed(Math.max(0, Math.round(-Math.log10(quote.tick))))));
    const sz = String(Number(order.sz.toFixed(quote.szDecimals)));
    const fired: { address: string; text: string }[] = [];
    for (const side of [{ address: order.taker.address, taker: true }, { address: order.makerAddress, taker: false }]) {
      const entry = this.config.watch.find((w) => w.alert_next === true && same(w.address, side.address));
      if (!entry || fired.some((f) => same(f.address, side.address))) continue;
      const label = this.labels.get(side.address.toLowerCase());
      const bought = side.taker ? order.buy : !order.buy;
      fired.push({ address: side.address, text: `${shortOf(side.address)}${label ? ` (${label})` : ""} just traded: ${bought ? "BUY" : "SELL"} ${sz} ${quote.name} @ ${px} ($${(order.sz * order.px).toFixed(0)}) as ${side.taker ? "taker" : "maker"}` });
    }
    if (fired.length === 0) return;
    // one alert each: the flags go
    for (const entry of this.config.watch) if (fired.some((f) => same(f.address, entry.address))) entry.alert_next = false;
    for (const f of fired) this.host.alert(order.coin, f.text);
    this.dirty = true;
  }

  /** The dexs a dossier reads: the main one and every HIP-3 dex with a market. */
  private dexList(): string[] {
    const dexs = new Set<string>([""]);
    for (const quote of this.host.perps()) dexs.add(quote.dex);
    return [...dexs];
  }

  /** Spends `weight` of the request budget, or says how long to wait for room (the oldest reads leave the minute). */
  private reserve(now: number, weight: number): Spend | number {
    const used = this.usedLastMinute(now);
    if (used + weight <= DOSSIER_BUDGET_PER_MIN) {
      const spend = { t: now, w: weight };
      this.spends.push(spend);
      return spend;
    }
    const left = [...this.sends.map((t) => ({ t, w: WEIGHT_PER_READ })), ...this.spends].sort((a, b) => a.t - b.t);
    let total = used;
    for (const read of left) {
      total -= read.w;
      if (total + weight <= DOSSIER_BUDGET_PER_MIN) return Math.max(1, read.t + 60_000 - now);
    }
    return 60_000;
  }

  private working(kept: Kept): boolean {
    return kept.positions === "waiting" || kept.positions === "in_flight" || kept.fills === "waiting" || kept.fills === "in_flight";
  }

  /** The made-up part of an address's book: positions on the dexs the scanner does not read (all of them for an account that is not simulated), and the trades of the day before the desk started. */
  private extra(address: string, account: Account | undefined, isVault: boolean) {
    const key = address.toLowerCase();
    let made = this.extras.get(key);
    if (!made) {
      const quotes: BookQuote[] = this.host.perps().map((q) => ({ coin: q.coin, name: q.name, dex: q.dex, mid: q.mid, szDecimals: q.szDecimals, maxLeverage: q.maxLeverage }));
      const seed = hash32(key);
      // a simulated account holds what it trades on the main dex and, besides, a few positions on the other dexs; any other address, 2 to 6 across all
      const others = quotes.filter((q) => q.dex !== "");
      const held = account ? account.pos.size : 0;
      // about one address in six holds nothing at all: its card says so, and keeps the trades of the day
      const flat = !account && !isVault && seed % 6 === 0;
      const positions = isVault || flat ? [] : account ? syntheticPositions(key, others, Math.max(1 + (seed % 3), 2 - held)) : syntheticPositions(key, quotes, 2 + (seed % 5));
      const coins = [...positions.map((p) => p.coin), ...(account ? [...account.pos.keys()] : [])];
      const fills = syntheticFills(key, quotes, this.host.now() - 300_000, coins);
      made = { positions, fills, idle: 0.05 + ((seed >>> 8) % 56) / 100, flat: flat ? 20_000 + ((seed >>> 4) % 900) * 1_000 : null };
      this.extras.set(key, made);
    }
    return made;
  }

  /** What the account holds and did right now, as a dossier says it. */
  private makeBook(address: string): DossierBook {
    const account = this.accounts.find((a) => same(a.address, address));
    const members = this.accounts.filter((a) => a.role === "member" && a.vault !== null && same(a.vault, address));
    const isVault = members.length > 0;
    const made = this.extra(address, account, isVault);
    const positions: DossierPosition[] = [];
    // the margin and the unrealized P&L of the made-up positions: what they add to the account's value
    let madeValue = 0;
    const put = (coin: string, szi: number, entry: number, lev: number, cross: boolean, liq: number | null): DossierPosition | null => {
      const quote = this.host.quote(coin);
      if (!quote || Math.abs(szi) < EPS) return null;
      const mark = quote.mid;
      const value = Math.abs(szi) * mark;
      const added: DossierPosition = {
        coin,
        name: quote.name,
        dex: quote.dex,
        side: szi > 0 ? "long" : "short",
        szi,
        entry_px: entry,
        mark_px: mark,
        value_usd: value,
        unrealized_pnl: (mark - entry) * szi,
        leverage: lev,
        cross,
        liquidation_px: liq,
        liq_distance_pct: liq === null ? null : ((liq - mark) / mark) * 100,
      };
      positions.push(added);
      return added;
    };
    if (account) {
      for (const [coin, pos] of account.pos) put(coin, pos.szi, pos.entry, pos.lev, pos.cross, this.liquidationPx(account, coin));
    } else if (isVault) {
      // a vault is its members' book, with no liquidation price of its own
      const net = new Map<string, { szi: number; cost: number }>();
      for (const member of members) {
        for (const [coin, pos] of member.pos) {
          const held = net.get(coin) ?? { szi: 0, cost: 0 };
          held.szi += pos.szi;
          held.cost += pos.szi * pos.entry;
          net.set(coin, held);
        }
      }
      for (const [coin, held] of net) if (Math.abs(held.szi) > EPS) put(coin, held.szi, held.cost / held.szi, 5, true, null);
    }
    for (const p of made.positions) {
      const added = put(p.coin, p.szi, p.entry, p.lev, p.cross, p.liq);
      if (added) madeValue += added.value_usd / added.leverage + added.unrealized_pnl;
    }
    const value = account ? this.value(account) + madeValue : isVault ? members.reduce((sum, member) => sum + this.value(member), 0) : (made.flat ?? madeValue * (1 + made.idle));
    const recorded = account ? account.fills : (this.anonymousFills.get(address.toLowerCase()) ?? []);
    const all = [...recorded, ...made.fills];
    const names = new Map(this.host.perps().map((q) => [q.coin, q.name]));
    const fills: DossierFill[] = all.slice(0, FILLS_SENT).map((f) => ({ t_ms: f.t_ms, coin: f.coin, name: names.get(f.coin) ?? f.coin, side: f.side, dir: f.dir, px: f.px, sz: f.sz, usd: f.px * f.sz, closed_pnl: f.closed_pnl, fee: f.fee, taker: f.taker }));
    return { value, positions, dexs: this.dexList(), fills, fillsAll: all.length };
  }

  /** The reads that are due, started when the budget has room for them; the ones in flight finish. */
  private tickDossiers(now: number) {
    if (this.kept.length === 0) return;
    let waiting = false;
    for (const kept of this.kept) {
      if (this.working(kept) && now - kept.askedMs > ASK_TIMEOUT_MS) {
        for (const part of ["positions", "fills"] as const) if (kept[part] === "waiting" || kept[part] === "in_flight") kept[part] = "failed";
        if (kept.errors.length === 0) kept.errors.push("no answer from Hyperliquid");
        kept.retryMs = null;
        this.pushDossier(kept.address, now);
        continue;
      }
      if (kept.positions === "in_flight" && now >= kept.positionsAt) this.finishPositions(kept, now);
      if (kept.fills === "in_flight" && now >= kept.fillsAt) this.finishFills(kept, now);
      if (kept.positions === "waiting") {
        const weight = POSITIONS_WEIGHT * this.dexList().length;
        const spent = this.reserve(now, weight);
        if (typeof spent === "number") {
          kept.retryMs = spent;
          waiting = true;
        } else {
          kept.positions = "in_flight";
          kept.positionsAt = now + POSITIONS_READ_MS;
          kept.weight += weight;
          kept.retryMs = null;
        }
        continue;
      }
      if (kept.fills === "waiting" && kept.positions !== "in_flight") {
        // the weight of the answer: 20, and 1 for every 20 trades in it (the simulated desk knows how many there are)
        const weight = FILLS_WEIGHT + Math.min(FILLS_EXTRA_MAX, Math.ceil(this.makeBook(kept.address).fillsAll / 20));
        const spent = this.reserve(now, weight);
        if (typeof spent === "number") {
          kept.retryMs = spent;
          waiting = true;
        } else {
          kept.fills = "in_flight";
          kept.fillsAt = now + FILLS_READ_MS;
          kept.weight += weight;
          kept.retryMs = null;
        }
      }
    }
    // the scanner stands back while a click waits for room
    if (waiting) this.yieldUntil = now + 2_000;
  }

  private finishPositions(kept: Kept, now: number) {
    if (this.dossiersFail) {
      kept.errors = ["main: Hyperliquid answered 429"];
      kept.positions = "failed";
      // nothing to put the fills next to
      if (kept.fills === "waiting") {
        kept.fills = "failed";
        kept.fillsError = "the positions could not be read";
      }
    } else {
      kept.errors = [];
      kept.book = { ...this.makeBook(kept.address), fills: kept.book?.fills ?? [], fillsAll: kept.book?.fillsAll ?? 0 };
      kept.fetchedMs = now;
      kept.positions = "done";
    }
    this.dirty = true;
    this.tickDossiers(now);
    this.pushDossier(kept.address, now);
  }

  private finishFills(kept: Kept, now: number) {
    const book = this.makeBook(kept.address);
    if (kept.book) {
      kept.book.fills = book.fills;
      kept.book.fillsAll = book.fillsAll;
    }
    kept.fillsError = null;
    kept.fills = "done";
    this.tickDossiers(now);
    this.pushDossier(kept.address, now);
  }

  private pushDossier(address: string, now: number) {
    this.pushes.push({ t: "dossier", ...this.dossierView(address, now) });
  }

  /** The `dossier` pushes made since the last call, oldest first: the desk sends them to the page. */
  drainPushes(): Record<string, unknown>[] {
    const out = this.pushes;
    this.pushes = [];
    return out;
  }

  /** What the route answers and the push carries (`dossier_view` of core_dossier.rs). */
  private dossierView(address: string, now: number): DossierAnswer {
    const key = address.toLowerCase();
    const kept = this.kept.find((k) => k.address === key);
    const budget = { per_min: DOSSIER_BUDGET_PER_MIN, ttl_ms: DOSSIER_TTL_MS };
    if (!kept) return { address: key, state: "none", retry_ms: null, errors: [], budget, dossier: null };
    const state = kept.positions === "done" ? "ready" : kept.positions === "failed" ? "failed" : kept.positions === "in_flight" ? "loading" : "waiting";
    const book = kept.book;
    let dossier: Dossier | null = null;
    if (book && kept.fetchedMs > 0) {
      const watch = this.config.watch.find((w) => same(w.address, key));
      const member = this.members.get(key);
      const positions = [...book.positions].sort((a, b) => b.value_usd - a.value_usd);
      let long = 0;
      let short = 0;
      let upnl = 0;
      let nearest: { coin: string; name: string; distance_pct: number } | null = null;
      for (const p of positions) {
        if (p.szi > 0) long += p.value_usd;
        else short += p.value_usd;
        upnl += p.unrealized_pnl;
        if (p.liq_distance_pct !== null && (nearest === null || Math.abs(p.liq_distance_pct) < Math.abs(nearest.distance_pct))) nearest = { coin: p.coin, name: p.name, distance_pct: p.liq_distance_pct };
      }
      const fillsState = kept.fills === "done" ? "ready" : kept.fills === "failed" ? "failed" : kept.fills === "in_flight" ? "loading" : "waiting";
      const seen = [...this.rows]
        .reverse()
        .filter((row) => same(row.taker, key) || (row.maker !== null && same(row.maker, key)))
        .slice(0, SEEN_SENT)
        .map((row) => {
          const asTaker = same(row.taker, key);
          return { t_ms: row.t_ms, coin: row.coin, name: row.display ?? row.coin, side: (asTaker === row.buy ? "buy" : "sell") as "buy" | "sell", as: (asTaker ? "taker" : "maker") as "taker" | "maker", px: row.px, usd: asTaker ? row.usd : row.maker_usd, intent_label: asTaker ? row.intent_label ?? null : null, confirmed: row.confirmed };
        });
      dossier = {
        address: key,
        short: shortOf(key),
        label: this.labels.get(key) ?? null,
        kind: watch?.kind === "vault" ? "vault" : member ? "vault_member" : "wallet",
        vault: member ? member.vault : null,
        watched: watch !== undefined,
        alert_next: watch?.alert_next === true,
        fetched_ms: kept.fetchedMs,
        age_ms: Math.max(0, now - kept.fetchedMs),
        account_value: book.value,
        positions,
        totals: { long_usd: long, short_usd: short, net_usd: long - short, unrealized_pnl: upnl, positions: positions.length },
        nearest_liq: nearest,
        dexs: book.dexs,
        fills: { state: fillsState, error: kept.fillsError, rows: book.fills, more: book.fillsAll > FILLS_SENT, window_h: FILLS_WINDOW_H },
        seen,
        errors: [...kept.errors],
        weight: kept.weight,
      };
    }
    return { address: key, state, retry_ms: kept.retryMs, errors: [...kept.errors], budget, dossier };
  }

  /** `POST /api/xray/dossier`: the dossier when it is kept and fresh, else it is read (the answer says how far it is). */
  dossier(body: Record<string, unknown>): DossierAnswer {
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!isAddress(address)) this.host.refuse(`${address || "(empty)"} is not an address: an address is 0x and 40 hex digits`);
    const key = address.toLowerCase();
    const now = this.host.now();
    const known = this.kept.find((k) => k.address === key);
    const fresh = known !== undefined && (this.working(known) || (known.positions === "done" && now - known.fetchedMs < DOSSIER_TTL_MS && body.refresh !== true));
    if (!fresh) {
      if (this.kept.filter((k) => this.working(k)).length >= DOSSIERS_AT_ONCE) this.host.refuse(`${DOSSIERS_AT_ONCE} dossiers are being read already: this one in a moment`);
      // what was read before stays on screen while the new read runs
      if (known) this.kept.splice(this.kept.indexOf(known), 1);
      this.kept.push({ address: key, askedMs: now, positions: "waiting", fills: "waiting", positionsAt: 0, fillsAt: 0, book: known?.book ?? null, fetchedMs: known?.fetchedMs ?? 0, weight: 0, retryMs: null, errors: [], fillsError: null });
      if (this.kept.length > DOSSIERS_KEPT) {
        const at = this.kept.findIndex((k) => !this.working(k));
        if (at >= 0) this.kept.splice(at, 1);
      }
      this.tickDossiers(now);
    }
    return this.dossierView(key, now);
  }

  /** `POST /api/xray/alert-next`: one alert on the account's next print on a followed market; an unwatched account joins the watch list. */
  alertNext(body: Record<string, unknown>): { address: string; alert_next: boolean; config: XrayConfig } {
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!isAddress(address)) this.host.refuse(`${address || "(empty)"} is not an address: an address is 0x and 40 hex digits`);
    if (typeof body.on !== "boolean") this.host.refuse("alert-next needs `on`: true to arm the alert, false to clear it");
    const on = body.on === true;
    const key = address.toLowerCase();
    const watch = this.config.watch.map((w) => ({ ...w }));
    const found = watch.find((w) => w.address === key);
    if (found) found.alert_next = on;
    else if (on) watch.push({ address: key, label: (typeof body.label === "string" ? body.label : "").trim().slice(0, 32), kind: "whale", added_ms: this.host.now(), alert_next: true });
    else this.host.refuse(`${key} is not on the watch list`);
    this.configure({ ...this.config, watch });
    return { address: key, alert_next: on, config: this.config };
  }

  // test hooks: what the tests of the page do to the scene

  /** The dossiers' reads fail from now on (as when Hyperliquid answers 429 to every one). */
  failDossiers(on: boolean) {
    this.dossiersFail = on;
  }

  /** The scanner waits `ms` as after an HTTP 429. */
  rateLimit(ms: number) {
    const now = this.host.now();
    this.pausedUntil = now + ms;
    this.stats.rate_limited += 1;
    this.stats.last_error = "HTTP 429: too many requests";
    this.dirty = true;
  }

  /**
   * One of the cross-margin whales (or the account at `address`) starts to lose margin, so that in about 20 s its liquidation price meets the
   * mark and its position is liquidated. Returns the account's address, or null when no account can be squeezed. The scene does this by itself
   * every ten minutes or so (the first one after the first ten); the tests and a screenshot ask for it.
   */
  squeezeNow(address?: string): string | null {
    const now = this.host.now();
    const victims = this.accounts.filter((a) => a.role === "whale" && a.cross && a.refundAt === null && a.pos.size > 0 && [...a.pos.keys()].some((coin) => this.followed(coin)));
    const victim = address ? this.accounts.find((a) => same(a.address, address)) : victims[Math.floor(this.squeezeRnd() * victims.length)];
    if (!victim || victim.refundAt !== null || victim.pos.size === 0) {
      this.nextSqueeze = now + 60_000;
      return null;
    }
    const span = 20_000;
    this.squeeze = { address: victim.address, until: now + span + 8_000, at: now, rate: (Math.max(0, this.headroom(victim)) * 1.1) / span };
    return victim.address;
  }

  /** An order of an account lands now, `usd` of notional at the market's price (a test hook); returns the row's id when the scanner made one. */
  orderNow(address: string, coin: string, usd: number, buy: boolean): number | null {
    const account = this.accounts.find((a) => same(a.address, address));
    const quote = this.host.quote(coin);
    if (!account || !quote || !(usd > 0)) return null;
    const before = this.nextRow;
    this.fire(account, coin, (buy ? 1 : -1) * Math.max(quote.lot, Number((usd / quote.mid).toFixed(quote.szDecimals))), false, this.host.now());
    return this.nextRow > before ? before : null;
  }

  /** Every account the scanner knows is read now, at no cost to the budget. */
  readAll() {
    const now = this.host.now();
    for (const entry of this.tracked.values()) this.finishRead(entry.address, now);
  }
}
