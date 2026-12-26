// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the BOTS screen shows (v1.3, the owner's approved layout of 19.12, v130/design/bots-main): the six tiles of the gateway, the cells
// of the dense table, the chosen bot's scope, costs and protection, and its journal in human lines. Pure functions of what the desk
// sends (src/botsDesk.ts): a number the desk does not send is an empty cell or a word ("no traffic", "not measured yet"), never made up.
//
// Share mode (src/shareMode.ts): the address and every sum in $ are hidden; labels, markets, percentages and bps stay. A hidden sum is
// never shown as dots in the place of a figure people look at: the cell says what can be said instead (long / short, up / down, the
// share of a limit), and the card's main figures are fills, refusals and the cost in bps.

import { fmtFixed, pxText } from "./format.ts";
import { deskMinute } from "./deskTime.ts";
import { shortAnswer } from "./errors.ts";
import {
  ago,
  inRunIn,
  refusedToday,
  type BotRow,
  type GateDoor,
  type Pulse,
  type ReadWays,
  usd,
} from "./botsDesk.ts";

export interface Look {
  /** sums in $ are hidden (share mode with amounts hidden) */
  hideUsd: boolean;
  now: number;
}

/**
 * The desk's time now, for what the bots screen reads against the server's times (the age of a bot's last request, its fills of the last
 * minute): the newest server time of the snapshot (`state.now_ms`) moved on by the page's own time since the snapshot came (`at`, `now` on
 * the page's clock); the page's time when the snapshot has none. A browser clock off by minutes said "0 filled, last min" with fills
 * landing and a request's age below zero (film v4, 22.12).
 */
export function deskNow(rows: BotRow[], at: number, now: number): number {
  const server = Math.max(0, ...rows.map((r) => r.state?.now_ms ?? 0));
  return server > 0 && at > 0 ? server + Math.max(0, now - at) : now;
}

/** What a stop the exchange has not confirmed left behind, from its report (`left`): it said "position closed" beside "not confirmed yet" (LEDGER 101). */
function stillThere(report: { [key: string]: unknown }): string[] {
  const left = report.left as { orders?: unknown; positions?: unknown; spot?: unknown } | undefined;
  const coins = (rows: unknown) => (Array.isArray(rows) ? rows.map((row) => String((row as { coin?: unknown }).coin ?? "")).filter(Boolean) : []);
  const resting = Number(left?.orders ?? 0);
  const open = coins(left?.positions);
  const spot = coins(left?.spot);
  return [
    ...(resting > 0 ? [`${resting} order${resting === 1 ? "" : "s"} still rest${resting === 1 ? "s" : ""}`] : []),
    ...(open.length > 0 ? [`position still open on ${open.join(", ")}`] : []),
    ...(spot.length > 0 ? [`spot tokens still held: ${spot.join(", ")}`] : []),
  ];
}

/**
 * The order of a row of choices that must not move under the pointer: the order it had (`prev`) stands, the ones no longer there go, new
 * ones join at the end in their rank; the first time it is the rank. Orders in flight ranked its markets by the bots' activity on every
 * snapshot, and they changed places under a pointer on its way (film v4, 22.12: a click meant for HYPE landed on ETH).
 */
export function steadyOrder(prev: readonly string[], ranked: readonly string[]): string[] {
  const kept = prev.filter((c) => ranked.includes(c));
  return [...kept, ...ranked.filter((c) => !kept.includes(c))];
}

/** How long an order just sent counts for its market in `atWork`, ms: a bot that moves its quotes takes them off for a moment. */
const JUST_SENT_MS = 6000;

/** What the bots have at work on a market: the orders resting there now and the ones sent in the last seconds. */
export function atWork(rows: readonly { state?: { now_ms: number; orders?: readonly { coin: string }[]; flow?: readonly { kind: string; coin?: string; at_ms: number }[] } | null }[], coin: string): number {
  return rows.reduce((n, { state }) => {
    if (!state) return n;
    const resting = (state.orders ?? []).filter((o) => o.coin === coin).length;
    const sent = (state.flow ?? []).filter((p) => p.kind === "order" && p.coin === coin && state.now_ms - p.at_ms <= JUST_SENT_MS).length;
    return n + Math.max(resting, sent);
  }, 0);
}

/**
 * The market Orders in flight opens on: the one the book already shows while the bots work there (the person's own choice stands), else the
 * one with the most at work, the earlier of the ranked between equals.
 */
export function flightMarket(shown: string | null | undefined, ranked: readonly string[], work: (coin: string) => number): string | null {
  if (shown && ranked.includes(shown) && work(shown) > 0) return shown;
  return ranked.reduce<string | null>((best, c) => (best === null || work(c) > work(best) ? c : best), null);
}

export type Ink = "lime" | "sky" | "red" | "amber" | "dim" | "fg";

export interface Tile {
  key: string;
  label: string;
  value: string;
  /** 0..1, the bar under the value */
  bar: number;
  note: string;
  ink: Ink;
}

const n0 = (v: number) => Math.round(v).toLocaleString("en-US");

/** A count with its noun: "1 bot", "3 bots". */
export const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// a figure the desk has not measured is a word where it is shown (a tile: "no traffic", "not measured yet"), never a dash; the table's cell stays empty
const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const ms = (v: number | null | undefined) => (isNum(v) ? `${n0(v)} ms` : "");
const bps = (v: number | null | undefined, digits = 1) => (isNum(v) ? fmtFixed(v, digits) : "");
const clamp = (v: number) =>
  Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;

/** The rate guard's part the tiles read (src/types.ts RateGuard): the address's REST weight a minute and the 429s this process met. */
export interface GuardPart {
  weight_60s?: number | null;
  weight_cap?: number | null;
  hits?: number;
  /** (RC7 «B») the person's read endpoints, each with its own budget of the minute */
  endpoints?: { host: string; used_60s: number; budget: number }[];
}

/** The bots' share of the IP weight a minute (core_bots.rs BOT_READ_SHARE_PCT): the rest is the desk's own reserve. */
export const BOT_READ_SHARE_PCT = 60;

/** Volume-weighted cost after 30 s of all bots, and of their taker fills alone (what market orders cost them). */
export function costOfAll(rows: BotRow[]): {
  all: number | null;
  taker: number | null;
} {
  let [sum, on] = [0, 0];
  for (const r of rows) {
    const c = r.state?.costs;
    const v = c?.volume_usd ?? 0;
    if (c && typeof c.cost_after_30s_bps === "number" && v > 0) {
      sum += c.cost_after_30s_bps * v;
      on += v;
    }
  }
  let [tSum, tOn] = [0, 0];
  for (const r of rows) {
    const t = (
      r.state?.costs as
        | {
            taker?: { cost_after_30s_bps?: number | null; volume_usd?: number };
          }
        | null
        | undefined
    )?.taker;
    const v = t?.volume_usd ?? 0;
    if (t && typeof t.cost_after_30s_bps === "number" && v > 0) {
      tSum += t.cost_after_30s_bps * v;
      tOn += v;
    }
  }
  return { all: on > 0 ? sum / on : null, taker: tOn > 0 ? tSum / tOn : null };
}

/** (RC7 «A») "stream 120 · REST 4" (and "· endpoint N" when one answered): the reads of a minute or of the session by way. */
export function readsText(w: ReadWays | undefined): string {
  if (!w) return "stream 0 · REST 0";
  const parts = [`stream ${n0(w.stream)}`, `REST ${n0(w.rest)}`];
  if (w.endpoint > 0) parts.push(`endpoint ${n0(w.endpoint)}`);
  return parts.join(" · ");
}

/** What a gateway tile says before any bot has sent a request, and for a figure the desk has not measured: words, never a dash. */
export const NO_TRAFFIC = "no traffic";
export const NOT_MEASURED = "not measured yet";

/** "stream 15 · REST 3": a no-break space between each word and its number, so a wrapped line never leaves a number alone. */
const keepTogether = (text: string) => text.replace(/\b(stream|REST|endpoint) (?=\d)/g, "$1\u00a0");

/** The six figures of the gateway, left to right (v1.3.1: the summary row of the list, in ordinary letters). */
export function gateTiles(
  rows: BotRow[],
  door: GateDoor | undefined,
  guard: GuardPart | undefined,
): Tile[] {
  const cap = guard?.weight_cap ?? null;
  const used = guard?.weight_60s ?? null;
  const reserve =
    cap === null ? null : Math.round((cap * (100 - BOT_READ_SHARE_PCT)) / 100);
  const subs = rows.reduce((s, r) => s + (r.ws?.subscriptions ?? 0), 0);
  const minute: ReadWays = rows.reduce(
    (s, r) => ({
      stream: s.stream + (r.reads?.minute.stream ?? 0),
      rest: s.rest + (r.reads?.minute.rest ?? 0),
      endpoint: s.endpoint + (r.reads?.minute.endpoint ?? 0),
    }),
    { stream: 0, rest: 0, endpoint: 0 },
  );
  const sockets = rows.reduce((s, r) => s + (r.ws?.connections ?? 0), 0);
  const reconnects = rows.reduce((s, r) => s + (r.gate?.reconnects ?? 0), 0);
  const over50 = door?.overhead_p50_us;
  const over95 = door?.overhead_p95_us;
  // microseconds as ms; callers say a word when the desk has measured nothing (no request has gone through the door yet)
  const usText = (v: number) =>
    v < 1_000 ? `${(v / 1_000).toFixed(2)} ms` : `${(v / 1_000).toFixed(1)} ms`;
  const cost = costOfAll(rows);
  // a cost is known 30 s after a fill: with a fill and no figure yet it is not "no fills" (the card says the same)
  const waits = cost.all === null && rows.some((r) => (r.state?.costs?.fills ?? 0) > 0);
  const hits = guard?.hits ?? null;
  // the door times the answers to a bot's orders and cancels (a read comes from the desk's memory), and in Paper and Replay the answer is KERF's own (a few ms): with no bot in Live the figure is
  // not Hyperliquid's round trip, and with both it is a mix. The tile says whose answers it timed (Desk health has the desk's own trip)
  const live = rows.filter((r) => r.mode === "live").length;
  const trip =
    live === 0
      ? { label: "Round trip, Paper", why: "KERF's own answers to orders and cancels in Paper and Replay: no bot is in Live, so this is not Hyperliquid's round trip (Desk health has the desk's)" }
      : live === rows.length
        ? { label: "Round trip", why: "Hyperliquid's answers to the bots' orders and cancels" }
        : { label: "Round trip, Live and Paper", why: "Hyperliquid's answers to orders and cancels of the bots in Live together with KERF's own in Paper and Replay: the Live trip alone is longer" };
  return [
    {
      key: "weight",
      label: "Requests a minute",
      value: cap === null ? n0(used ?? 0) : `${n0(used ?? 0)} of ${n0(cap)}`,
      bar: used !== null && cap ? clamp(used / cap) : 0,
      // a line each: the desk's reserve, the bots' reads of the minute by way, each read endpoint's own minute
      note: [
        ...(reserve === null ? [] : [`desk reserve ${n0(reserve)}`]),
        // a number stays with its word when the line wraps ("REST" and "0" on two lines read as a stray zero)
        `bot reads/min ${keepTogether(readsText(minute))}`,
        ...(guard?.endpoints ?? []).map((e) => `${e.host} ${n0(e.used_60s)} / ${n0(e.budget)}`),
      ].join("\n"),
      ink: used !== null && cap && used / cap > 0.8 ? "amber" : "lime",
    },
    {
      key: "overhead",
      label: "Delay KERF adds",
      value: isNum(over50) ? usText(over50) : NO_TRAFFIC,
      bar: isNum(over50) ? clamp(over50 / 10_000) : 0,
      note: isNum(over95) ? `p95 ${usText(over95)}` : NOT_MEASURED,
      ink: "lime",
    },
    {
      key: "trip",
      label: trip.label,
      value: isNum(door?.upstream_p50_ms) ? ms(door?.upstream_p50_ms) : NO_TRAFFIC,
      bar: isNum(door?.upstream_p50_ms) ? clamp(door.upstream_p50_ms / 500) : 0,
      note: `${isNum(door?.upstream_p95_ms) ? `p95 ${ms(door?.upstream_p95_ms)}` : NOT_MEASURED}\n${trip.why}`,
      ink: "fg",
    },
    {
      key: "429",
      label: "429 answers",
      value: n0(hits ?? 0),
      bar: hits ? 1 : 0,
      note: isNum(door?.waits_p95_ms) ? `door waits p95 ${ms(door?.waits_p95_ms)}` : "no door waits yet",
      ink: hits ? "red" : "lime",
    },
    {
      key: "ws",
      label: "Streams",
      value: `${n0(subs)} subs`,
      bar: sockets > 0 ? 1 : 0,
      note: `${n0(sockets)} socket${sockets === 1 ? "" : "s"} · ${n0(reconnects)} reconnect${reconnects === 1 ? "" : "s"}`,
      ink: "fg",
    },
    {
      key: "cost",
      label: "Cost",
      value: cost.all !== null ? `${bps(cost.all)} bps` : waits ? "not yet" : "no fills",
      bar: cost.all !== null && cost.taker ? clamp(cost.all / cost.taker) : 0,
      note: waits ? "known 30 s after a fill" : cost.taker === null ? "no market orders" : `market orders ${bps(cost.taker)}`,
      ink: "lime",
    },
  ];
}

/** The share of the bot's fills made as a maker, by volume; null: no fill yet. */
/**
 * The client's word for a line of the screen: its name when it gave one. A bot that was never heard has "no client seen yet"; a bot
 * that is heard and gave no name has no word at all, so "On line" does not stand over "no client seen yet" (lead 23.12).
 */
export function clientWord(row: BotRow, client: string): string {
  if (client && client !== "—") return client;
  return row.state?.heard_ms != null || row.gate?.last_ms ? "" : "no client seen yet";
}

/**
 * The name of the list's lane, where the bots' orders cross. Hyperliquid gets the orders of a bot in Live only: in the sandbox, and while
 * every bot is in Paper or Replay, the orders are simulated and the lane does not name the exchange.
 */
export function onTheirWay(rows: readonly Pick<BotRow, "mode">[], demo: boolean): string {
  return !demo && rows.some((r) => r.mode === "live") ? "Orders on their way to Hyperliquid" : "Orders on their way, simulated";
}

export function makerShare(row: BotRow): number | null {
  const c = row.state?.costs as
    { volume_usd?: number; maker?: { volume_usd?: number } } | null | undefined;
  const all = c?.volume_usd ?? 0;
  const maker = c?.maker?.volume_usd;
  if (!all || typeof maker !== "number") return null;
  return maker / all;
}

// under $10 with its cents: a day of -$0.03 never reads -$0
const usdText = (v: number, signed = false) =>
  `${signed && v > 0.005 ? "+" : v < -0.005 ? "−" : ""}$${Math.abs(v) >= 10_000 ? `${(Math.abs(v) / 1_000).toFixed(1)}k` : Math.abs(v) < 10 ? Math.abs(v).toFixed(2) : n0(Math.abs(v))}`;

/** The day of all bots in $, for the summary row: the sum of what each bot made today; null: the desk sent no day of any bot. */
export function dayOfAll(rows: readonly BotRow[], look: Look): { text: string; ink: Ink } {
  const known = rows.filter((r) => typeof r.state?.day.pnl_usd === "number");
  if (!known.length) return { text: "no fills", ink: "dim" };
  const sum = known.reduce((s, r) => s + (r.state?.day.pnl_usd ?? 0), 0);
  const flat = Math.abs(sum) < 0.005;
  return {
    text: look.hideUsd ? (flat ? "0" : sum > 0 ? "▲" : "▼") : flat ? "$0.00" : usdText(sum, true),
    ink: flat ? "fg" : sum > 0 ? "lime" : "red",
  };
}

export interface Cells {
  client: string;
  status: string;
  market: string;
  position: string;
  pnl: string;
  pnlInk: Ink;
  cost: string;
  maker: string;
  ordersMin: string;
  weightMin: string;
  p95: string;
  refused: string;
  refusedInk: Ink;
  last: string;
}

/** One row of the table. */
export function cells(row: BotRow, status: string, look: Look): Cells {
  // a figure the desk does not have for this bot yet is an empty cell of the table, never a dash
  const out = cellsOf(row, status, look);
  for (const key of Object.keys(out) as (keyof Cells)[]) if (out[key] === "—") (out as unknown as Record<string, string>)[key] = "";
  return out;
}

function cellsOf(row: BotRow, status: string, look: Look): Cells {
  const s = row.state;
  const held = (s?.markets ?? []).filter((m) => Number(m.position) !== 0);
  let position = "flat";
  if (held.length) {
    // the core sends sums as decimal strings: a number before adding, or "" + "-87.276" reads NaN
    const usd = held.reduce((sum, m) => sum + (Number(m.position_usd) || 0), 0);
    const long = held.every((m) => Number(m.position) > 0);
    const short = held.every((m) => Number(m.position) < 0);
    if (look.hideUsd) {
      const limit = row.limits.max_position_usd;
      const worst = Math.max(...held.map((m) => Math.abs(Number(m.worst_usd) || 0)));
      position = `${long ? "long" : short ? "short" : "mixed"}${limit > 0 ? ` ${Math.round((worst / limit) * 100)}%` : ""}`;
    } else position = usdText(usd, true);
  }
  const pnl = s?.day.pnl_usd ?? null;
  const refused = refusedToday(row);
  const g = row.gate;
  const quiet = g?.last_ms
    ? look.now - g.last_ms
    : s?.heard_ms
      ? s.now_ms - s.heard_ms
      : null;
  const maker = makerShare(row);
  return {
    client: g?.client ?? "—",
    status: status.toLowerCase(),
    market: row.coins.length ? row.coins.join(" ") : "all",
    position,
    pnl:
      pnl === null
        ? "—"
        : look.hideUsd
          ? pnl > 0
            ? "▲"
            : pnl < 0
              ? "▼"
              : "0"
          : pnl === 0
            ? "0"
            : usdText(pnl, true),
    pnlInk: pnl === null || pnl === 0 ? "dim" : pnl > 0 ? "lime" : "red",
    cost: bps(s?.costs?.cost_after_30s_bps),
    maker: maker === null ? "—" : `${Math.round(maker * 100)}%`,
    ordersMin: g ? n0(g.orders_min) : String(s?.orders_min ?? "—"),
    weightMin: g ? n0(g.weight_min) : "—",
    p95: g?.p95_ms == null ? "—" : n0(g.p95_ms),
    refused: refused > 0 ? `✕ ${refused}` : "0",
    refusedInk: refused > 0 ? "amber" : "dim",
    last: quiet === null ? "never" : ago(quiet),
  };
}

export interface ScopeLine {
  k: string;
  v: string;
}

// share mode: a limit in $ reads "set" (it is there, its sum is not shown), never dots
const money = (v: number, look: Look) =>
  look.hideUsd ? "set" : usd(v);

/** The token's scope: what KERF lets this bot do. */
export function scope(row: BotRow, look: Look): ScopeLine[] {
  const L = row.limits;
  const lines: ScopeLine[] = [
    {
      k: "markets",
      v: `${row.coins.length ? row.coins.join(" ") : "all"}${row.max_leverage ? ` · leverage ≤ ${row.max_leverage}×` : ""}`,
    },
    {
      k: "max order",
      v: row.max_order_usd > 0 ? money(row.max_order_usd, look) : "no limit",
    },
    {
      k: "max position",
      v: L.max_position_usd > 0 ? money(L.max_position_usd, look) : "no limit",
    },
    {
      k: "day loss",
      v:
        L.max_day_loss_usd > 0
          ? `${money(L.max_day_loss_usd, look)} → ${L.day_loss === "close" ? "close" : "pause"}`
          : "no limit",
    },
    {
      k: "silence",
      v: L.silence_s
        ? `${L.silence_s} s → ${L.silence === "stay" ? "tell" : L.silence}`
        : "off",
    },
    {
      k: "orders/min",
      v: `${row.gate?.orders_min ?? row.state?.orders_min ?? 0} / ${L.max_orders_min || "no limit"}`,
    },
  ];
  if (inRunIn(row))
    lines.push({
      k: "run-in",
      v: look.hideUsd
        ? "first 20 fills capped"
        : "first 20 fills ≤ $50 an order",
    });
  return lines;
}

export interface CostBar {
  k: string;
  v: string;
  /** 0..1 of the largest part */
  w: number;
}

/** The cost of the day in bps and its parts: the exchange's fee, the price against the mid at sending, the markout at 30 s, KERF's fee. */
/** total null: no fill yet (nothing to measure); a part not measured yet is left out. */
export function costParts(row: BotRow): { total: string | null; parts: CostBar[] } {
  const c = row.state?.costs as
    | {
        cost_after_30s_bps?: number | null;
        fee_bps?: number | null;
        slippage_bps?: number | null;
        markout_30s_bps?: number | null;
        fee_kerf_usd?: number;
        volume_usd?: number;
      }
    | null
    | undefined;
  const kerf = c?.volume_usd
    ? ((c.fee_kerf_usd ?? 0) / c.volume_usd) * 1e4
    : null;
  const raw = [
    { k: "HL fee", v: c?.fee_bps ?? null },
    { k: "price", v: c?.slippage_bps ?? null },
    {
      k: "markout 30s",
      v: typeof c?.markout_30s_bps === "number" ? -c.markout_30s_bps : null,
    },
    { k: "KERF", v: kerf },
  ];
  const top = Math.max(0.0001, ...raw.map((p) => Math.abs(p.v ?? 0)));
  return {
    total: c?.volume_usd && typeof c.cost_after_30s_bps === "number" ? bps(c.cost_after_30s_bps) : null,
    parts: raw.filter((p) => c?.volume_usd && typeof p.v === "number" && Number.isFinite(p.v)).map((p) => ({
      k: p.k,
      v: bps(p.v),
      w: clamp(Math.abs(p.v ?? 0) / top),
    })),
  };
}

/** What protects the bot's positions now: one short line each (the approved card), the desk's longer words in `title` for a hover. */
export function protection(row: BotRow): { text: string; title?: string; /** it protects nothing now: a grey mark, not a green tick */ off?: true }[] {
  const s = row.state;
  const out: { text: string; title?: string; off?: true }[] = [];
  if (s) {
    const why = s.insurance.why ?? undefined;
    if (s.insurance.armed)
      out.push({ text: `dead man's switch on${s.insurance.until_ms ? ` until ${deskMinute(s.insurance.until_ms)}` : ""}`, title: why });
    else out.push({ text: why && /stop/i.test(why) ? "dead man's switch off while a stop is set" : "dead man's switch off", title: why, off: true });
  }
  const L = row.limits;
  if (L.max_day_loss_usd > 0) out.push({ text: `day loss → ${L.day_loss === "close" ? "close" : "pause"}` });
  if (L.silence_s) out.push({ text: `silent ${L.silence_s} s → ${L.silence === "stay" ? "tell" : L.silence}` });
  const builder = (row as { builder?: unknown }).builder;
  if (builder) out.push({ text: `builder code ${String(builder)}`, title: `another builder's code on its orders: ${String(builder)}` });
  return out;
}

export interface JournalLine {
  at: number;
  ink: Ink;
  title: string;
  sub: string;
  /** the whole line as the desk wrote it, for Copy */
  raw: string;
  /** a routine request the door ignored (approveBuilderFee, setReferrer): folded into one grey line by default */
  routine?: true;
  /** the one grey line that stands for the routine lines; a click opens or folds them */
  fold?: { n: number; open: boolean };
  /** an order or a cancel the bot sent. A quoting bot sends them every few seconds: the common log can leave them out to keep its fills in sight */
  sent?: true;
}

/** The journal as the card draws it (owner 20.12): the routine requests the door ignored are one grey line, "N routine requests ignored",
 *  in the place of the newest of them; open, they follow it. */
export function foldRoutine(lines: JournalLine[], open: boolean): JournalLine[] {
  const routine = lines.filter((l) => l.routine);
  if (!routine.length) return lines;
  const n = routine.length;
  const head: JournalLine = {
    at: routine[0]!.at,
    ink: "dim",
    title: `${n} routine request${n === 1 ? "" : "s"} ignored`,
    sub: "",
    raw: routine.map((l) => l.raw).join("\n"),
    fold: { n, open },
  };
  const out: JournalLine[] = [];
  let placed = false;
  for (const l of lines) {
    if (!l.routine) out.push(l);
    else if (!placed) {
      placed = true;
      out.push(head, ...(open ? routine : []));
    }
  }
  return out;
}

const RULE_WORDS: Record<string, string> = {
  markets: "markets",
  max_order: "max order",
  max_position: "max position",
  day_loss: "day loss",
  rate: "orders a minute",
  hours: "hours",
  price: "price band",
  leverage: "leverage",
  run_in: "run-in",
  pause: "Pause all",
};

/** Who confirmed or refused: the exchange in Live; in Paper and Replay the desk's simulator plays it, and the line says so. */
const confirmedBy = (simulated: boolean) => (simulated ? "confirmed, simulated" : "confirmed by the exchange");

/** An order of a bot that only closes, as the journal names it: "sell 0.5 stop market at 1900". A stop or a target stands at its trigger, any other order at its price. */
function closingOrder(o: Record<string, unknown>): string {
  const side = o.side === "A" ? "sell" : "buy";
  const kind = String(o.orderType ?? "").toLowerCase();
  const trigger = o.isTrigger === true && Number(o.triggerPx) > 0;
  const at = trigger ? String(o.triggerPx) : String(o.limitPx ?? "");
  const what = trigger ? (kind && kind !== "limit" ? kind : "stop") : "order";
  return `${side} ${String(o.sz ?? "")} ${what}${at ? ` at ${at}` : ""}`.replace(/\s+/g, " ").trim();
}

/** What the door did to the bot, as its journal says it when it happens. */
const CHAOS_WORDS: Record<string, string> = {
  info429: "a read was answered 429",
  exchange429: "an order request was answered 429",
  lost_answer: "an order was placed and its answer lost",
  drop: "the bot's sockets were dropped",
  slow: "the next answers to its orders come 3 s late",
};
const CHAOS_SHORT: Record<string, string> = {
  info429: "429 on a read",
  exchange429: "429 on an order",
  lost_answer: "lost answer",
  drop: "dropped socket",
  slow: "late answers",
};

function eventLine(
  e: {
    event: string;
    at_ms: number;
    [key: string]: unknown;
  },
  simulated = false,
): JournalLine {
  const raw = JSON.stringify(e);
  switch (e.event) {
    case "exit_report": {
      const n = Number(e.orders_canceled ?? 0);
      const orders = `${n} order${n === 1 ? "" : "s"} canceled`;
      // a stop with no order to take off and a position closed says only that
      // the bot's own cancel (kind "cancel") is not a stop: a stop is the exit of the bot (kind "exit")
      if (e.kind === "cancel")
        return {
          at: e.at_ms,
          ink: "dim",
          title: e.confirmed ? `cancel · ${confirmedBy(simulated)}` : "cancel not confirmed yet",
          sub: orders,
          raw,
          sent: true,
        };
      // the desk took off what opens and left what only closes (Pause all, a bot that went silent, its hours): not a stop of the bot
      if (e.keep_reduce_only === true && !e.flatten)
        return {
          at: e.at_ms,
          ink: e.confirmed ? "dim" : "amber",
          title: e.confirmed ? `entries taken off · ${confirmedBy(simulated)}` : "entries not confirmed off yet",
          sub: `${orders} · stops and exits stay`,
          raw,
        };
      return {
        at: e.at_ms,
        ink: e.confirmed ? "lime" : "amber",
        title: e.confirmed
          ? `stopped · ${confirmedBy(simulated)}`
          : "stop not confirmed yet",
        sub: e.confirmed ? `${n === 0 && e.flatten ? "position closed" : `${orders}${e.flatten ? ", position closed" : ""}`} · nothing left` : [orders, ...stillThere(e)].join(" · "),
        raw,
      };
    }
    case "stopped":
      // told again when KERF starts: the stop was kept in the desk's file, nothing is canceled now
      if (e.before_restart === true)
        return { at: e.at_ms, ink: "fg", title: `stopped by ${String(e.by ?? "a person")} before the restart`, sub: "still stopped · Resume lets it trade again", raw };
      return {
        at: e.at_ms,
        ink: "fg",
        title: `stopped by ${String(e.by ?? "a person")}`,
        sub: e.flatten ? "orders canceled, position closed" : "orders canceled",
        raw,
      };
    case "close_refused":
      // the exchange refused the closing order of an exit: the desk's own words say what is still counted as the bot's
      return { at: e.at_ms, ink: "amber", title: `✕ close refused${e.coin ? ` · ${String(e.coin)}` : ""}`, sub: typeof e.text === "string" ? e.text : "the exchange refused the closing order", raw };
    case "resumed":
      return { at: e.at_ms, ink: "lime", title: "resumed", sub: "", raw };
    case "taken_off":
      // Pause all takes a bot's resting entries off and leaves its stops and exits
      if (e.why === "pause") return { at: e.at_ms, ink: "amber", title: "held by Pause all", sub: "its resting entries are taken off · stops and exits stay", raw };
      return {
        at: e.at_ms,
        ink: "amber",
        title: "taken off the market",
        sub: String(e.why ?? ""),
        raw,
      };
    case "leftovers": {
      // v1.3.1: the bot's position on a market is gone and nothing of its own can open there any more, so the desk took off what the bot
      // still had resting there that only closes (a stop, a target, the order of an intent). What was taken off, then why, in plain words
      const orders = Array.isArray(e.orders) ? (e.orders as Array<Record<string, unknown>>) : [];
      const coin = String(e.coin ?? orders[0]?.coin ?? "");
      const n = orders.length;
      const many = n !== 1;
      return {
        at: e.at_ms,
        ink: "amber",
        title: `KERF took off ${n === 0 ? "the closing orders" : many ? `${n} closing orders` : "a closing order"}${coin ? ` on ${coin}` : ""}`,
        sub: `${n ? `${orders.map((o) => closingOrder(o)).join(", ")} · ` : ""}the bot holds nothing${coin ? ` on ${coin}` : ""} now: left resting, ${n === 1 ? "it" : "they"} would close a position that is not the bot's`,
        raw,
      };
    }
    case "resized": {
      // v1.3.1: an order of the bot that only closes was larger than what the bot holds (a stop over 6 after it closed 2), and the
      // bot did not make it smaller itself, so the desk did: the order stays, at the size the bot holds
      const was = (e.was && typeof e.was === "object" ? e.was : {}) as Record<string, unknown>;
      const coin = String(e.coin ?? was.coin ?? "");
      // `"sz":"0"` with `"canceled":true`: the bot's other closing orders there are as large as what it holds already, so this one
      // was taken off whole. "made smaller, now 0" said that of an order that is gone
      if (e.canceled === true)
        return {
          at: e.at_ms,
          ink: "amber",
          title: `KERF took off a closing order${coin ? ` on ${coin}` : ""}`,
          sub: `${closingOrder(was)} · the bot's other closing orders${coin ? ` on ${coin}` : ""} are as large as what it holds: this one would close a position that is not the bot's`,
          raw,
        };
      return {
        at: e.at_ms,
        ink: "amber",
        title: `KERF made a closing order smaller${coin ? ` on ${coin}` : ""}`,
        sub: `${closingOrder(was)}, now ${String(e.sz ?? "")} · the bot holds no more${coin ? ` on ${coin}` : ""}: the rest of it would close a position that is not the bot's`,
        raw,
      };
    }
    case "resize_failed": {
      // the same order, and the change did not happen: it rests as it was, and a fill of it would close a part of what a person holds
      const order = (e.order && typeof e.order === "object" ? e.order : {}) as Record<string, unknown>;
      const coin = String(e.coin ?? order.coin ?? "");
      const error = String(e.error ?? "").replace(/^limit \w+: /, "");
      return {
        at: e.at_ms,
        ink: "red",
        title: `A closing order${coin ? ` on ${coin}` : ""} is larger than what the bot holds`,
        sub: `${closingOrder(order)}, the bot holds ${String(e.sz ?? "")} · KERF could not make it smaller${error ? ` (${shortAnswer(error)})` : ""}: make it smaller, or cancel it and place it again. If it fills, it closes a part of what you hold there`,
        raw,
      };
    }
    case "no_stop": {
      // a position of the bot has stood a minute with less than its size under the bot's own stop-losses (`position`, and `stops`:
      // the size they cover). The line with no words of its own read "no stop · coin ETH · position 4 · stops 0"
      const coin = String(e.coin ?? "");
      const covered = Number(e.stops);
      return {
        at: e.at_ms,
        ink: "amber",
        title: `${covered > 0 ? "its stop-losses are smaller than its position" : "no stop-loss"}${coin ? ` on ${coin}` : ""}`,
        sub: `the bot holds ${String(e.position ?? "")}, its own stop-losses cover ${covered > 0 ? String(e.stops) : "none of it"} · a stop of another bot or of yours is not counted`,
        raw,
      };
    }
    case "day_loss":
      return {
        at: e.at_ms,
        ink: "red",
        title: "day loss reached",
        sub: [typeof e.lost_usd === "number" ? `lost ${usd(e.lost_usd)}` : "", typeof e.limit_usd === "number" ? `limit ${usd(e.limit_usd)}` : ""].filter(Boolean).join(" · "),
        raw,
      };
    case "fill_receipt": {
      // the fill in one line, as bots-main draws it: coin, side and who took it; under it the exchange's oid, the fee and the markout
      // in bps (the keys as the desk wrote them stay in raw)
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
      // a figure and its unit never part at the end of a line
      const one = (v: number | null) => (v === null ? null : `${fmtFixed(v, 1).replace("-", "−")}\u00a0bps`);
      const fee = one(n(e.fee_bps));
      const mk = one(n(e.markout_30s_bps));
      const sell = e.side === "A";
      // the size tells the parts of one order apart (two fills of one oid); a size is no sum of money, share mode keeps it
      const words = [
        n(e.sz) !== null ? String(e.sz) : null,
        e.oid != null ? `oid ${String(e.oid)}` : null,
        fee && `fee\u00a0${fee}`,
        mk && `markout\u00a030\u00a0s\u00a0${mk}`,
        e.exit === true ? "closing" : null,
      ].filter(Boolean);
      return {
        at: e.at_ms,
        ink: sell ? "sky" : "lime",
        title: `${String(e.coin ?? "")} ${sell ? "sell" : "buy"} filled${e.liquidity ? ` · ${String(e.liquidity)}` : ""}`.trim(),
        sub: words.join(" · "),
        raw,
      };
    }
    default: {
      const rest = Object.entries(e)
        .filter(([k]) => k !== "event" && k !== "at_ms")
        // an amount in $ and an id are no words for a person: they stay in raw (Copy)
        .filter(([k, v]) => !/_usd$/.test(k) && !(typeof v === "string" && /^0x[0-9a-f]{16,}$/i.test(v)))
        .map(
          ([k, v]) =>
            // an average price comes with every digit of the division: it reads as a price does everywhere (`pxText`)
            `${k} ${typeof v === "object" ? JSON.stringify(v) : /(^|_)px$/.test(k) ? pxText(String(v)) : String(v)}`,
        );
      return {
        at: e.at_ms,
        ink: "dim",
        title: e.event.replace(/_/g, " "),
        sub: rest.join(" · "),
        raw,
      };
    }
  }
}

function pulseLine(p: Pulse, look: Look): JournalLine | null {
  const raw = JSON.stringify(p);
  const side = p.buy === undefined ? "" : p.buy ? " buy" : " sell";
  const at = p.px ? ` @ ${pxText(p.px)}` : "";
  const size = p.sz && !look.hideUsd ? `${p.sz}` : "";
  if (p.kind === "fill")
    return {
      at: p.at_ms,
      ink: p.buy === false ? "sky" : "lime",
      title: `${p.coin ?? ""}${side} filled${p.maker === undefined ? "" : p.maker ? " · maker" : " · taker"}`,
      sub: `${size}${at}`.trim(),
      raw,
    };
  if (p.kind === "order")
    return {
      at: p.at_ms,
      ink: "dim",
      title: `${p.coin ?? ""}${side} order sent`,
      sub: `${size}${at}`.trim(),
      raw,
      sent: true,
    };
  if (p.kind === "cancel")
    return { at: p.at_ms, ink: "dim", title: "cancel sent", sub: "", raw, sent: true };
  return null;
}

/** The bot's journal, newest first: refusals, what the door ignored, the desk's events and the bot's orders and fills, in human lines. */
export function journalLines(
  row: BotRow,
  look: Look,
  limit = 60,
): JournalLine[] {
  const out: JournalLine[] = [];
  // in Paper and Replay the desk's simulator plays the exchange: a line says "simulated" where Live says "the exchange"
  const simulated = row.mode !== "live";
  for (const j of row.journal ?? []) {
    const raw = `${j.rule} ${j.text}`;
    if (j.kind === "info") {
      const action = /^(\w+) ignored/.exec(j.text)?.[1] ?? j.rule;
      out.push({
        at: j.at_ms,
        ink: "dim",
        title: `${action} ignored`,
        sub: "KERF keeps the key · not counted as a refusal",
        raw,
        routine: true,
      });
    } else if (j.kind === "late") {
      // a cancel that came after the fill or an earlier cancel: the ordinary race of a quoting bot
      out.push({ at: j.at_ms, ink: "dim", title: "cancel came late", sub: "the order was already filled or canceled", raw, sent: true });
    } else if (j.kind === "rejected") {
      // sent, and the exchange said no (a post-only that would cross): not a refusal of KERF. In Paper and Replay the simulator said it
      out.push({ at: j.at_ms, ink: "dim", title: simulated ? "rejected, simulated" : "rejected by the exchange", sub: shortAnswer(j.text), raw });
    } else if (j.kind === "refusal") {
      const coin = /^(?:limit \w+: )?([A-Z0-9]+(?::[A-Z0-9]+)?) is not\b/.exec(
        j.text,
      )?.[1];
      const rule = RULE_WORDS[j.rule] ?? j.rule;
      // the order Pause all held back: the desk's own no, in its own name
      if (j.rule === "pause") out.push({ at: j.at_ms, ink: "amber", title: "✕ stopped by Pause all · order", sub: "never sent · no new order until Resume all", raw });
      else
        out.push({
          at: j.at_ms,
          ink: "amber",
          // "refused" is no rule's name: the desk's own no that is no limit (an order it could not read, a guard, KERF closing)
          title: `✕ refused · ${coin ? `${coin} ` : ""}order${j.rule === "refused" ? "" : ` · rule “${rule}”`}`,
          sub: `never sent · ${j.text.replace(/^limit \w+: /, "")}`,
          raw,
        });
    } else {
      out.push({
        at: j.at_ms,
        ink: "dim",
        // a move between worlds and the desk's own sample bot say whole sentences
        title: j.rule === "world" || j.rule === "sample" ? j.text : `${j.rule}: ${j.text}`,
        sub: "",
        raw,
      });
    }
  }
  for (const c of row.chaos_journal ?? []) {
    const raw = JSON.stringify(c);
    if (c.what === undefined) out.push({ at: c.at_ms, ink: "sky", title: `Chaos: ${CHAOS_WORDS[c.situation] ?? c.situation}`, sub: "", raw });
    else out.push({ at: c.at_ms, ink: c.ok ? "lime" : "amber", title: `${c.ok ? "✓ passed" : "✕ failed"} · ${CHAOS_SHORT[c.situation] ?? c.situation}`, sub: c.what, raw });
  }
  const events = row.state?.events ?? [];
  // a fill is one line. The desk writes its receipt again when the markouts come in (the same `tid`): the line stands at the time of the
  // fill and says what the last knows, so the markout joins the fill's line and makes no second one. The desk writes the first receipt with the
  // 5 s markout: by that hour a fill made before Stop stood after it, as if a stopped bot had traded
  const receipts = new Map<string, { first: number; last: (typeof events)[number] }>();
  for (const e of events) {
    if (e.event !== "fill_receipt") {
      out.push(eventLine(e, simulated));
      continue;
    }
    const id = e.tid != null ? `tid ${String(e.tid)}` : `${String(e.oid)} ${String(e.coin)} ${String(e.side)} ${String(e.px)} ${String(e.sz)} ${String(e.time)}`;
    const had = receipts.get(id);
    // the fill's own time; a receipt without one, or with a time after the receipt itself, stands where it was written
    const made = typeof e.time === "number" && e.time > 0 && e.time <= e.at_ms ? e.time : e.at_ms;
    receipts.set(id, { first: Math.min(had?.first ?? made, made), last: !had || e.at_ms >= had.last.at_ms ? e : had.last });
  }
  for (const r of receipts.values()) out.push({ ...eventLine(r.last, simulated), at: r.first });
  // a fill with its receipt is told once, by the receipt (it has the oid, the fee and the markout)
  const key = (coin: unknown, sell: boolean, px: unknown, sz: unknown) => `${String(coin)} ${sell} ${Number(px)} ${Number(sz)}`;
  const receipted = new Set(events.filter((e) => e.event === "fill_receipt").map((e) => key(e.coin, e.side === "A", e.px, e.sz)));
  for (const p of row.state?.flow ?? []) {
    if (p.kind === "fill" && receipted.has(key(p.coin, p.buy === false, p.px, p.sz))) continue;
    const line = pulseLine(p, look);
    if (line) out.push(line);
  }
  const lines = out.sort((a, b) => b.at - a.at).slice(0, limit);
  if (!look.hideUsd) return lines;
  // share mode: a sum of money is a word, never dots
  return lines.map((l) => ({
    ...l,
    title: hideSums(l.title),
    sub: l.raw.includes('"day_loss"') ? "past its limit" : hideSums(l.sub),
  }));
}

const SUM = String.raw`[+\-−]?\$\s?[\d,]+(?:\.\d+)?`;
const hideSums = (s: string) =>
  s
    .replace(new RegExp(`is worth ${SUM} above`, "g"), "is above")
    .replace(new RegExp(`\\bthe ${SUM} `, "g"), "the ")
    .replace(new RegExp(SUM, "g"), "a set sum");

/** The card's main figures when sums in $ are hidden: fills, refusals and the cost in bps. */
export function shareFigures(row: BotRow): {
  fills: string;
  refused: string;
  cost: string;
} {
  return {
    fills: n0(row.state?.costs?.fills ?? 0),
    refused: n0(refusedToday(row)),
    cost: isNum(row.state?.costs?.cost_after_30s_bps) ? bps(row.state?.costs?.cost_after_30s_bps) : "none",
  };
}

/** The gateway's address a bot is given: the desk's own origin when this page is the desk, the default port otherwise (demo). */
export const DEFAULT_GATE = "http://127.0.0.1:8787";
export function gateBase(origin: string, demo: boolean): string {
  if (demo) return DEFAULT_GATE;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)
    ? origin
    : DEFAULT_GATE;
}
