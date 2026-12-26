// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Top traders (X-Ray, opt-in): the best traders of Hyperliquid's leaderboard by profit, their positions, what they do with them, and where their entries and
// liquidation prices stand on the chart. The desk makes the view (crates/kerf/src/core_toptraders.rs, docs/api-spec.md 3.31) and pushes it as
// `{"t": "top_traders"}`; this file is everything the page decides about it that is not drawing: the shape of the view, the words of each state, the
// consent, the sorting and the filters of the table, the events, the live fills and their setting, and the marks the chart draws. No DOM and no React in here, so it is tested on its own
// (tests/v123-top-traders.test.mjs). The store and the requests are src/topTradersStore.ts.

import { fmtCompact } from "./format.ts";
import { readAge } from "./xray.ts";

// ---- the view of the core

export type TopState = "off" | "loading" | "ok" | "stale" | "no_data" | "unavailable";
export type TopWindow = "day" | "week" | "month" | "all_time";
export type TopSide = "long" | "short";
export type TopChange = "opened" | "increased" | "reduced" | "closed" | "flipped";

export interface TopPosition {
  coin: string;
  side: TopSide;
  szi: number;
  size: number;
  entry_px: number;
  mark_px: number | null;
  liquidation_px: number | null;
  unrealized_pnl: number;
  leverage: number;
  cross: boolean;
  position_value: number;
}

export interface TopTrader {
  rank: number;
  address: string;
  /** the name the trader gave themselves, when there is one */
  name: string | null;
  /** what to call them: the name, else the short address */
  label: string;
  pnl: number;
  /** a ratio: 0.5 is +50 % */
  roi: number;
  volume: number;
  account_value: number;
  perp_value: number | null;
  read_ms: number | null;
  stale: boolean;
  error: string | null;
  positions: TopPosition[];
  positions_total: number;
  exposure_usd: number;
  /** a `userFills` stream of this trader is open (otherwise the trader is only polled); absent on a desk older than live fills */
  live?: boolean;
  /** the desk's clock at the last message of that stream, or null */
  live_ms?: number | null;
}

export interface TopEvent {
  id: number;
  t_ms: number;
  rank: number;
  address: string;
  name: string | null;
  coin: string;
  change: TopChange;
  side: TopSide;
  before_szi: number;
  after_szi: number;
  delta: number;
  px: number;
  usd: number;
  since_ms: number | null;
  text: string;
  /** the change was announced as an alert (false: listed only, the rate limit or a long gap before it) */
  alert: boolean;
  /** where the change was seen: two reads of the positions ("poll") or the live stream ("fill"); absent on a desk older than live fills */
  source?: "poll" | "fill";
  /** fill only: the exchange's time of the last fill */
  fill_time_ms?: number | null;
  /** fill only: the exchange's own words for it, "Open Long", "Close Short", "Long > Short" */
  dir?: string | null;
  /** fill only: realised profit of the fills, USD */
  closed_pnl?: number | null;
  /** fill only: how many fills the change is made of */
  fills?: number | null;
}

export interface TopMark {
  rank: number;
  address: string;
  label: string;
  name: string | null;
  side: TopSide;
  size: number;
  entry_px: number;
  liquidation_px: number | null;
  unrealized_pnl: number;
  leverage: number;
  position_value: number;
  read_ms: number;
  stale: boolean;
}

export interface TopStatus {
  window: TopWindow;
  count: number;
  traders: number;
  read: number;
  period_ms: number;
  spacing_ms: number;
  budget_per_min: number;
  weight_per_read: number;
  used_last_min: number;
  in_flight: boolean;
  paused_until: number | null;
  stats: { reads: number; errors: number; rate_limited: number; events: number; last_error: string | null };
}

export interface TopSource {
  host: string;
  checks: number;
  downloads: number;
  not_modified: number;
  last_ok_ms: number | null;
  last_download_ms: number | null;
  next_check_ms: number | null;
  refresh_every_ms: number;
  bytes: number;
  rows: number;
  rows_skipped: number;
  took_ms: number | null;
  error: { reason: string; at_ms: number } | null;
}

export interface TopSettings {
  count: number;
  window: TopWindow;
  alerts: boolean;
  /** follow a few of the traders over the exchange's `userFills` stream (default on, once the feature is on) */
  live_fills?: boolean;
  /** how many at most, 0 to 8 (default 4) */
  live_max?: number;
}

export type TopLiveState = "off" | "idle" | "connecting" | "on" | "fallback" | "unavailable";

/** The `live` part of the view (docs/api-spec.md 3.31): the state of the streams, in one sentence the desk wrote, and the numbers behind the warning. */
export interface TopLive {
  enabled: boolean;
  state: TopLiveState;
  reason: string | null;
  /** the one sentence for the panel: shown as the desk wrote it */
  summary: string;
  streams: number;
  acked: number;
  /** the ceiling of the setting (8) */
  max: number;
  /** the setting `live_max` */
  max_setting: number;
  room: number;
  /** the streamed accounts other programs on this IP address keep */
  others_left: number;
  /** what the desk says of a setting above the default (null at 4 and below): shown as it is */
  warning: string | null;
  allowance: number;
  reserve: number;
  /** the unique accounts the desks of this process follow */
  desk_users: number;
  desk_connections: number;
  used: number;
  connection_open: boolean;
  connected: boolean;
  last_rx_ms: number | null;
  retry_at_ms: number | null;
  dropped: number;
}

export interface TopTradersView {
  t?: "top_traders";
  enabled: boolean;
  state: TopState;
  /** why there is no data, or why the ranking is old: the desk's own words */
  reason: string | null;
  last_good_ms: number | null;
  at_ms: number;
  network: string;
  settings: TopSettings;
  note: string | null;
  source: TopSource;
  /** the market the marks are for (the selected one) */
  coin: string;
  /** absent while it is off or unavailable */
  status?: TopStatus;
  traders: TopTrader[];
  events: TopEvent[];
  marks: TopMark[];
  /** null while the feature is off or unavailable (and on a desk older than live fills) */
  live?: TopLive | null;
}

export const TOP_HOST = "stats-data.hyperliquid.xyz";
export const TOP_COUNT = { min: 1, max: 50, normal: 20 } as const;
/** What the desk asks of the host: the weight a minute it may use of the 1,200 an address is allowed. */
export const TOP_BUDGET_OF = 1_200;

export const TOP_WINDOWS: readonly { id: TopWindow; label: string; title: string }[] = [
  { id: "day", label: "24H", title: "Ranked by profit over the last 24 hours" },
  { id: "week", label: "7D", title: "Ranked by profit over the last 7 days (the default)" },
  { id: "month", label: "30D", title: "Ranked by profit over the last 30 days" },
  { id: "all_time", label: "All", title: "Ranked by profit over all time" },
];

export const isTopWindow = (value: unknown): value is TopWindow => TOP_WINDOWS.some((window) => window.id === value);

/** The window as a short word for a column head and a sentence: `7D`. */
export function windowLabel(window: TopWindow): string {
  return TOP_WINDOWS.find((entry) => entry.id === window)?.label ?? window;
}

// ---- keeping what did not change (a view is pushed every few seconds)

/**
 * The view the core pushed, with every part that did not change since the last one kept as it was (the same object): a panel that reads only the table
 * does not draw again for a new heartbeat, and the chart draws again only when a mark moved. The clock (`at_ms`) is the one thing that always changes:
 * the panel reads its own.
 */
export function mergeTopTraders(before: TopTradersView | null, next: TopTradersView): TopTradersView {
  const keep = <K extends keyof TopTradersView>(key: K): TopTradersView[K] => (before && JSON.stringify(before[key]) === JSON.stringify(next[key]) ? before[key] : next[key]);
  const merged: TopTradersView = {
    enabled: next.enabled === true,
    state: next.state,
    reason: next.reason ?? null,
    last_good_ms: next.last_good_ms ?? null,
    at_ms: next.at_ms,
    network: next.network,
    settings: keep("settings"),
    note: next.note ?? null,
    source: keep("source"),
    coin: next.coin,
    status: keep("status"),
    traders: keep("traders"),
    events: keep("events"),
    marks: keep("marks"),
    live: keep("live") ?? null,
  };
  if (!before) return merged;
  const same = (Object.keys(merged) as (keyof TopTradersView)[]).every((key) => key === "at_ms" || before[key] === merged[key]);
  // only the clock moved: the same view with the new clock (a new object, but every part of it the one the panels already hold)
  return same ? (before.at_ms === merged.at_ms ? before : { ...before, at_ms: merged.at_ms }) : merged;
}

/** A shape check of what came over the wire: only a view that has the fields the panel reads is kept. */
export function isTopView(value: unknown): value is TopTradersView {
  if (typeof value !== "object" || value === null) return false;
  const view = value as Record<string, unknown>;
  return typeof view.state === "string" && ["off", "loading", "ok", "stale", "no_data", "unavailable"].includes(view.state) && Array.isArray(view.traders) && Array.isArray(view.events) && Array.isArray(view.marks) && typeof view.settings === "object" && view.settings !== null;
}

// ---- the switch

/** What `GET /api/top-traders/switch` answers (and the answer of a change). */
export interface TopSwitchView {
  enabled: boolean;
  /** where the current value comes from: the command line flag, kerf.toml, or neither (off) */
  source: "cli" | "config" | "off";
  host: string;
  hosts: string[];
  url: string;
  restart_required: boolean;
}

export const TOP_FLAG = "--allow-top-traders";
export const TOP_FLAG_COMMAND = `kerf run ${TOP_FLAG}`;
export const TOP_SWITCH_NAME = "Top traders";

/** The consent dialog: one confirm that names the host and says what is read, what is sent, what it costs and that it can be switched off. */
export const CONSENT_TITLE = "Switch on Top traders";
export const CONSENT_POINTS: readonly string[] = [
  `KERF downloads one public file, Hyperliquid's own leaderboard, from ${TOP_HOST}: a host it contacts for nothing else. It is not part of Hyperliquid's documented API: they can change or remove it without notice. When that happens Top traders says "No data", names the reason, and nothing else of the desk is affected.`,
  "What is sent is a plain GET of that one file (about 39 MB, asked for every 20 minutes and downloaded about once an hour). No key, no address, no cookie, nothing about you or your account.",
  `The positions of the best traders are read from Hyperliquid's own API, one account at a time, read-only. The budget is 40 request weight a minute out of the ${TOP_BUDGET_OF.toLocaleString("en-US")} an address may use, and less whenever your own trading needs the room.`,
  "With \"Live fills\" on, which it is until you switch it off in the Top view, the desk also holds one more WebSocket connection to Hyperliquid, the host it already talks to, with a few public subscriptions to the fills of some of the traders (4 by default). Each one names a trader's public address and nothing of yours.",
  "You can switch it off at any time, in one click and with no question: here, or in Setup, Feeds & MCP. Until you agree, KERF talks to Hyperliquid's API and nothing else.",
];
export const CONSENT_ENABLE = "Switch on Top traders";

export const LOCKED_BY_FLAG = `The desk was started with ${TOP_FLAG}, and the command line wins. To switch Top traders off here, quit and start KERF without the flag.`;

export interface TopSwitchWords {
  on: boolean;
  locked: boolean;
  state: string;
  hint: string;
  lock: string | null;
}

const TESTNET_LINE = "Top traders follows Hyperliquid's mainnet leaderboard; this desk is on testnet.";

/** The words of the switch for the state the core reports (null: the core has no such route, an older desk). */
export function switchWords(facts: Pick<TopSwitchView, "enabled" | "source" | "restart_required"> | null, testnet = false): TopSwitchWords {
  if (!facts) return { on: false, locked: true, state: "Not in this desk", hint: `This desk is older than Top traders. Start it with ${TOP_FLAG_COMMAND} on a desk that has it.`, lock: "This desk has no switch for Top traders: it was built before it existed." };
  const base = `The best traders of Hyperliquid's leaderboard by profit, their positions and what they do with them. One more host, ${TOP_HOST}, while it is on.`;
  if (facts.source === "cli") return { on: true, locked: true, state: "On · read-only", hint: `${base} Started with the command line flag.`, lock: LOCKED_BY_FLAG };
  if (facts.enabled) return { on: true, locked: false, state: testnet ? "On · not on testnet" : "On · read-only", hint: testnet ? TESTNET_LINE : base, lock: null };
  return { on: false, locked: false, state: "Off", hint: `${base} Off: KERF talks to Hyperliquid's API only.`, lock: null };
}

/** The toast after a change. */
export function changeToast(enabled: boolean): string {
  return enabled ? "Top traders is on: it reads Hyperliquid's leaderboard file" : "Top traders is off: KERF talks to Hyperliquid's API only";
}

// ---- what a state says

export type StateTone = "quiet" | "ok" | "warn" | "bad";

/** The chip of the header strip. */
export function stateChip(state: TopState): { label: string; tone: StateTone; title: string } {
  switch (state) {
    case "off":
      return { label: "Off", tone: "quiet", title: "Top traders is off: nothing is read" };
    case "loading":
      return { label: "Loading", tone: "warn", title: "The first ranking is being read from the leaderboard file" };
    case "ok":
      return { label: "OK", tone: "ok", title: "The ranking and the positions are up to date" };
    case "stale":
      return { label: "Stale", tone: "warn", title: "The leaderboard could not be refreshed: this is the last ranking read" };
    case "no_data":
      return { label: "No data", tone: "bad", title: "The leaderboard could not be read, and there is no earlier ranking" };
    case "unavailable":
      return { label: "Not on testnet", tone: "quiet", title: TESTNET_LINE };
  }
}

/** The card of the state that has no table: its title and its lines. */
export interface StateCard {
  title: string;
  lines: string[];
}

export const OFF_CARD: StateCard = {
  title: "Top traders is off",
  lines: [
    "The best traders on Hyperliquid by profit, their open positions, and what they do with them: an opened, increased, reduced, closed or flipped position is listed here, announced as an alert, and drawn on the chart.",
    `Switching it on downloads one public file, the leaderboard, from ${TOP_HOST} (about 39 MB, about once an hour). It is Hyperliquid's own file but not part of their documented API: they can change or remove it, and if they do this view says so and nothing else is affected.`,
  ],
};

export const LOADING_CARD: StateCard = {
  title: "Reading the leaderboard…",
  lines: ["The file is about 39 MB: the first ranking takes up to about 20 seconds, and the positions of the best traders follow one account at a time."],
};

export const TESTNET_CARD: StateCard = { title: "Not available on testnet", lines: [TESTNET_LINE] };

/** `3 min ago`, `never`: the time of the last good read, from the core's clock. */
export function lastGoodWords(lastGoodMs: number | null, now: number): string {
  return lastGoodMs === null || lastGoodMs <= 0 ? "never" : readAge(lastGoodMs, now);
}

/** `in 2 min`, `soon`: when the desk asks the host again. */
export function nextTryWords(nextMs: number | null | undefined, now: number): string {
  if (nextMs === null || nextMs === undefined || nextMs <= 0) return "soon";
  const seconds = Math.round((nextMs - now) / 1000);
  if (seconds <= 5) return "now";
  if (seconds < 90) return `in ${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `in ${minutes} min` : `in ${Math.round(minutes / 60)} h`;
}

/** The card of `no_data`: the reason as the desk gave it, the last good read, the next try. */
export function noDataCard(view: Pick<TopTradersView, "reason" | "last_good_ms" | "at_ms" | "source">): StateCard {
  return {
    title: "No data",
    lines: [view.reason ?? "The leaderboard could not be read.", `Last good read: ${lastGoodWords(view.last_good_ms, view.at_ms)}`, `Next try ${nextTryWords(view.source.next_check_ms, view.at_ms)}`],
  };
}

/** The banner over a stale table. */
export function staleBanner(view: Pick<TopTradersView, "reason" | "last_good_ms" | "at_ms">): string {
  return `The leaderboard could not be refreshed: ${view.reason ?? "no answer"}. This is the ranking of ${lastGoodWords(view.last_good_ms, view.at_ms)}; positions are still read.`;
}

/** The budget line of the header: how many traders, how often each is read, and what it costs. */
export function budgetLine(status: Pick<TopStatus, "traders" | "period_ms" | "budget_per_min" | "used_last_min"> | undefined, short = false): string {
  if (!status) return "";
  const seconds = Math.round(status.period_ms / 1000);
  const every = seconds >= 120 && seconds % 60 === 30 ? `${(seconds / 60).toFixed(1)} min` : seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${seconds} s`;
  const traders = `${status.traders} trader${status.traders === 1 ? "" : "s"}`;
  // a narrow card: the same facts in fewer words (the tooltip has the long form)
  if (short) return `${traders} · every ${every} · ${status.budget_per_min} of ${TOP_BUDGET_OF.toLocaleString("en-US")}/min`;
  return `${traders} · each read every ${every} · ${status.budget_per_min} of ${TOP_BUDGET_OF.toLocaleString("en-US")} weight a minute`;
}

/** The seconds left of a pause after HTTP 429, 0 when there is none. */
export function pausedFor(status: Pick<TopStatus, "paused_until"> | undefined, now: number): number {
  const until = status?.paused_until ?? null;
  return until !== null && until > now ? Math.ceil((until - now) / 1000) : 0;
}

// ---- the table

export type TopSort = "rank" | "pnl" | "exposure" | "market";
export type TopSideFilter = "all" | TopSide;

export const TOP_SORTS: readonly { id: TopSort; label: string; title: string }[] = [
  { id: "rank", label: "Rank", title: "The leaderboard's order: best profit first" },
  { id: "pnl", label: "P&L", title: "The best result in the window first" },
  { id: "exposure", label: "Exposure", title: "The largest open positions first" },
  { id: "market", label: "On market", title: "The largest position on the selected market first" },
];

export interface TopFilters {
  /** only traders with a position on this market (null: all) */
  coin: string | null;
  side: TopSideFilter;
  sort: TopSort;
}

export const DEFAULT_FILTERS: TopFilters = { coin: null, side: "all", sort: "rank" };

/** The position of `trader` on `coin`, if they have one (the largest eight are sent). */
export function positionOn(trader: Pick<TopTrader, "positions">, coin: string): TopPosition | null {
  return trader.positions.find((position) => position.coin === coin) ?? null;
}

/** The traders to list: the filter applied, in the order asked. The leaderboard's rank breaks a tie, so the order is the same every time. */
export function visibleTraders(traders: readonly TopTrader[], filters: TopFilters, selectedCoin: string): TopTrader[] {
  const wanted = filters.coin;
  const kept = traders.filter((trader) => {
    if (wanted !== null) {
      const there = positionOn(trader, wanted);
      if (!there) return false;
      if (filters.side !== "all" && there.side !== filters.side) return false;
      return true;
    }
    return filters.side === "all" || trader.positions.some((position) => position.side === filters.side);
  });
  const key = (trader: TopTrader): number => {
    switch (filters.sort) {
      case "pnl":
        return -trader.pnl;
      case "exposure":
        return -trader.exposure_usd;
      case "market":
        return -Math.abs(positionOn(trader, selectedCoin)?.position_value ?? 0);
      default:
        return trader.rank;
    }
  };
  return [...kept].sort((a, b) => key(a) - key(b) || a.rank - b.rank);
}

/** The name a trader goes by in the table: the name the person gave the wallet, else the leaderboard's own name or the short address. */
export function traderName(trader: Pick<TopTrader, "label" | "name" | "address">, own: { label: string } | null | undefined): string {
  return own?.label || trader.label || trader.name || trader.address;
}

/** A signed dollar figure of someone else's: `+$12.4M`, `-$640K`. It is not the person's own, so share mode leaves it (the panel is a public region). */
export function signedUsd(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return `${value < 0 ? "-" : "+"}$${fmtCompact(Math.abs(value))}`;
}

export function plainUsd(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : `$${fmtCompact(Math.abs(value))}`;
}

/** The return over the window as a percent: `+84%`, `+12.5%`, `-3.2%`. */
export function roiWords(roi: number): string {
  if (!Number.isFinite(roi)) return "—";
  const percent = roi * 100;
  const digits = Math.abs(percent) >= 100 ? 0 : 1;
  return `${percent < 0 ? "-" : "+"}${Math.abs(percent).toFixed(digits)}%`;
}

/** The leverage as the exchange writes it: `10x`, `3.5x`. */
export function leverageWords(leverage: number): string {
  return `${Number.isInteger(leverage) ? leverage : leverage.toFixed(1)}x`;
}

/** The liquidation price's distance from the mark as a signed percent (`-12.4`: below it), null when either is not known. */
export function liqDistancePct(position: Pick<TopPosition, "liquidation_px" | "mark_px" | "entry_px">): number | null {
  const liq = position.liquidation_px;
  const mark = position.mark_px ?? position.entry_px;
  if (liq === null || !(liq > 0) || !(mark > 0)) return null;
  return (liq / mark - 1) * 100;
}

/** One chip of the table's second line: `BTC ▲ $2.1M`. The first three, then `+N`. */
export interface PositionChip {
  coin: string;
  side: TopSide;
  usd: number;
}

export function positionChips(trader: Pick<TopTrader, "positions" | "positions_total">, shown = 3): { chips: PositionChip[]; more: number } {
  const chips = trader.positions.slice(0, shown).map((position) => ({ coin: position.coin, side: position.side, usd: Math.abs(position.position_value) }));
  return { chips, more: Math.max(0, Math.max(trader.positions_total, trader.positions.length) - chips.length) };
}

/** What a read of the trader says in the row: its age, or that it has none yet, and an error. */
export function readWords(trader: Pick<TopTrader, "read_ms" | "stale" | "error">, now: number): string {
  if (trader.read_ms === null) return "not read yet";
  return `${readAge(trader.read_ms, now)}${trader.stale ? " · stale" : ""}`;
}

// ---- live fills

/** The setting `live_max`: 0 to 8, 4 by default; from 5 up the desk warns what it leaves other programs on the address. */
export const LIVE_MAX = { min: 0, max: 8, normal: 4, warnFrom: 5 } as const;
/** What Hyperliquid allows an IP address: unique accounts across user streams. */
export const LIVE_ALLOWANCE = 10;

export const LIVE_FILLS_LABEL = "Live fills";
export const LIVE_FILLS_HINT = "Follow a few of the traders as they trade, over Hyperliquid's WebSocket: a change is listed within a second, at the fill's own price. Off: every trader is read once a minute.";
export const LIVE_STREAMS_LABEL = "Live streams: up to";
export const LIVE_STREAMS_NONE = "none: every trader is read once a minute";
export const LIVE_STREAMS_HELP = "Hyperliquid allows 10 streamed accounts per IP address. Your desk's own account uses one; other programs on the same address share the rest.";

/** The choices of the number of live streams: 0 to 8, the first one in words. */
export function liveStreamOptions(): { value: string; label: string; title: string }[] {
  return Array.from({ length: LIVE_MAX.max - LIVE_MAX.min + 1 }, (_, n) => ({
    value: String(n),
    label: n === 0 ? LIVE_STREAMS_NONE : String(n),
    title: n === 0 ? "No live streams: every trader is read by polling" : n === LIVE_MAX.normal ? "4: the default, which keeps at least three streamed accounts free for other programs on this IP address" : n > LIVE_MAX.normal ? `${n}: takes more of the 10 streamed accounts of this IP address. Asks first.` : `${n}: live streams, the rest of the traders are read by polling`,
  }));
}

/** The streams the desk will hold for a pick: the pick, or what is left of the allowance after the desk's own accounts, keeping one place free. */
export function streamsFor(deskUsers: number, picked: number): number {
  return Math.max(0, Math.min(picked, LIVE_ALLOWANCE - deskUsers - 1));
}

/**
 * What the desk will say of a pick above the default, worked out here so the person reads it BEFORE it is sent: the same sentence the desk puts in
 * `live.warning` once the setting is in force. Null at 4 and below (at least three places stay free for the others).
 */
export function pickWarning(deskUsers: number, picked: number): string | null {
  if (picked < LIVE_MAX.warnFrom) return null;
  const left = Math.max(0, LIVE_ALLOWANCE - deskUsers - streamsFor(deskUsers, picked));
  return `Other programs on this IP address will have ${left} streamed account${left === 1 ? "" : "s"} left.`;
}

/** The setting as the view says it (an older desk says nothing: the default). */
export const liveMaxOf = (settings: Pick<TopSettings, "live_max"> | undefined): number => (typeof settings?.live_max === "number" ? settings.live_max : LIVE_MAX.normal);
export const liveFillsOf = (settings: Pick<TopSettings, "live_fills"> | undefined): boolean => settings?.live_fills !== false;

/** The badge of the status line: the state of the streams as a word, and what it means. */
export function liveBadge(state: TopLiveState): { label: string; tone: StateTone | "live"; title: string } {
  switch (state) {
    case "on":
      return { label: "Live", tone: "live", title: "The streams are open: a change of these traders is listed within a second of the fill" };
    case "connecting":
      return { label: "Connecting", tone: "warn", title: "The desk asked for the streams and waits for Hyperliquid to answer" };
    case "idle":
      return { label: "Idle", tone: "quiet", title: "Nothing to stream yet: none of the followed traders holds a position" };
    case "fallback":
      return { label: "Fallback", tone: "warn", title: "The streams were given up (a refusal, a limit or a connection that kept dropping): every trader is read by polling, and the desk tries again later" };
    case "unavailable":
      return { label: "Unavailable", tone: "quiet", title: "There is no room or no connection to spare for the streams: every trader is read by polling" };
    case "off":
      return { label: "Off", tone: "quiet", title: "Live fills are off, or the number of streams is 0: every trader is read by polling" };
  }
}

/** The mark of a trader that is followed live: `LIVE 3 s`, and in its tooltip the last message and the last read. Null for a trader that is only polled. */
export function liveMark(trader: Pick<TopTrader, "live" | "live_ms" | "read_ms">, now: number): { text: string; title: string } | null {
  if (trader.live !== true) return null;
  const since = trader.live_ms === null || trader.live_ms === undefined ? null : eventAge(trader.live_ms, now);
  const last = since === null ? "no message yet" : `last message ${since} ago`;
  return {
    text: since === null ? "Live" : `Live ${since}`,
    title: `Followed live over Hyperliquid's WebSocket: ${last}. The desk still reads the positions to confirm them (${trader.read_ms === null ? "not read yet" : `last read ${readAge(trader.read_ms, now)}`}).`,
  };
}

/** The third line of a change that came from a fill: the exchange's own words, the fill's time and how many fills it sums. Null for a change seen between two reads. */
export function fillLine(event: Pick<TopEvent, "source" | "dir" | "fill_time_ms" | "fills" | "closed_pnl">, clock: (ms: number) => string): string | null {
  if (event.source !== "fill") return null;
  const parts: string[] = [];
  if (event.dir) parts.push(event.dir);
  if (typeof event.fill_time_ms === "number" && event.fill_time_ms > 0) parts.push(`fill ${clock(event.fill_time_ms)}`);
  if (typeof event.fills === "number" && event.fills > 0) parts.push(`${event.fills} fill${event.fills === 1 ? "" : "s"}`);
  if (typeof event.closed_pnl === "number" && Math.abs(event.closed_pnl) >= 1) parts.push(`realised ${signedUsd(event.closed_pnl)}`);
  return parts.length === 0 ? "live fill" : parts.join(" · ");
}

// ---- the changes

export const CHANGE_BADGES: Record<TopChange, { text: string; title: string }> = {
  opened: { text: "Opened", title: "A position that was not there at the last read" },
  increased: { text: "Increased", title: "The position grew" },
  reduced: { text: "Reduced", title: "The position shrank" },
  closed: { text: "Closed", title: "The position is gone" },
  flipped: { text: "Flipped", title: "The position changed side" },
};

export const NOT_ANNOUNCED = "listed, not announced (a rate limit, or no read for more than 10 minutes before)";

/** The age of an event as a short phrase: `12 s`, `3 min`, `2 h`. */
export function eventAge(tMs: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - tMs) / 1000));
  if (seconds < 90) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** The `#3` an alert of the desk starts with, or null. The rank is what links an alert to the trader. */
export function rankOfAlert(text: string): number | null {
  const found = /^#(\d{1,2}) /.exec(text);
  if (!found) return null;
  const rank = Number(found[1]);
  return rank >= 1 && rank <= TOP_COUNT.max ? rank : null;
}

// ---- the chart

/** The most ranks the chart draws, and how near two lines may be before they are one. */
export const MARKS_MAX_RANKS = 10;
export const MARKS_MERGE_BPS = 5;
export const MARK_NAME_MAX = 14;

export interface ChartLine {
  kind: "entry" | "liq";
  px: number;
  /** the side of the first (best) trader on the line */
  side: TopSide;
  /** what the tag says */
  text: string;
  /** every mark that stands on the line: the first is the best rank, and the name each goes by */
  marks: TopMark[];
  names: string[];
  /** every one of them is a stale read */
  stale: boolean;
}

function shortName(label: string): string {
  const letters = Array.from(label);
  return letters.length > MARK_NAME_MAX ? `${letters.slice(0, MARK_NAME_MAX - 1).join("")}…` : label;
}

/** `12.4`, `0.0831`, `1.2K`: a size as a tag writes it. */
export function tagSize(size: number): string {
  const abs = Math.abs(size);
  if (abs >= 1e6) return `${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e4) return `${(abs / 1e3).toFixed(1)}K`;
  if (abs >= 100) return abs.toFixed(0);
  if (abs >= 1) return abs.toFixed(1);
  return abs.toPrecision(2);
}

/**
 * The lines the chart draws for the selected market: an entry line per mark and a liquidation line per mark that has one, only for the best
 * `MARKS_MAX_RANKS` ranks, and lines closer than `MARKS_MERGE_BPS` of the price of the same kind merged into one that says how many stand on it
 * (`#3 +2`). A view of another market has none. `label` gives the name a mark goes by (the person's own tag first). In rank order.
 */
export function chartLines(view: Pick<TopTradersView, "coin" | "marks" | "state"> | null | undefined, coin: string, label: (mark: TopMark) => string = (mark) => mark.label): ChartLine[] {
  if (!view || view.coin !== coin || (view.state !== "ok" && view.state !== "stale")) return [];
  const marks = [...view.marks].filter((mark) => mark.entry_px > 0 && Number.isFinite(mark.entry_px)).sort((a, b) => a.rank - b.rank).slice(0, MARKS_MAX_RANKS);
  const out: ChartLine[] = [];
  for (const kind of ["entry", "liq"] as const) {
    const groups: { px: number; marks: TopMark[] }[] = [];
    for (const mark of marks) {
      const px = kind === "entry" ? mark.entry_px : mark.liquidation_px;
      if (px === null || !(px > 0) || !Number.isFinite(px)) continue;
      const near = groups.find((group) => Math.abs(group.px / px - 1) * 10_000 < MARKS_MERGE_BPS);
      if (near) near.marks.push(mark);
      else groups.push({ px, marks: [mark] });
    }
    for (const group of groups) {
      const first = group.marks[0];
      const more = group.marks.length > 1 ? ` +${group.marks.length - 1}` : "";
      const text = kind === "entry" ? `#${first.rank} ${shortName(label(first))} ${first.side === "long" ? "L" : "S"} ${tagSize(first.size)}${more}` : `liq #${first.rank}${more}`;
      out.push({ kind, px: group.px, side: first.side, text, marks: group.marks, names: group.marks.map((mark) => label(mark)), stale: group.marks.every((mark) => mark.stale) });
    }
  }
  return out;
}

/** The lines of a tooltip over a chart line: who, how much, where, what it is worth now. */
export function lineTip(line: ChartLine, fmtPx: (px: number) => string, now: number): string[] {
  const out: string[] = [];
  for (const [index, mark] of line.marks.slice(0, 4).entries()) {
    out.push(`#${mark.rank} ${line.names[index] ?? mark.label} · ${mark.side.toUpperCase()} ${tagSize(mark.size)}`);
    out.push(`entry ${fmtPx(mark.entry_px)}${mark.liquidation_px !== null ? ` · liq ${fmtPx(mark.liquidation_px)}` : ""} · ${leverageWords(mark.leverage)}`);
    out.push(`unrealized ${signedUsd(mark.unrealized_pnl)} · read ${readAge(mark.read_ms, now)}${mark.stale ? " · stale" : ""}`);
  }
  if (line.marks.length > 4) out.push(`+${line.marks.length - 4} more on this line`);
  return out;
}

/** Why the Top overlay shows nothing, in one line; null when it shows something. */
export function topReason(view: Pick<TopTradersView, "state" | "coin" | "reason" | "marks"> | null | undefined, coin: string, shown: number): string | null {
  if (!view) return "top traders: waiting for the desk";
  if (view.state === "off") return "top traders: switched off (Setup, Feeds & MCP, or the Top view of X-Ray)";
  if (view.state === "unavailable") return "top traders: not on testnet";
  if (view.state === "loading") return "top traders: reading the leaderboard";
  if (view.state === "no_data") return `top traders: no data${view.reason ? ` (${view.reason})` : ""}`;
  if (view.coin !== coin) return `top traders: the desk reads the selected market only (${view.coin})`;
  if (shown === 0) return "top traders: none of the followed traders holds a position on this market";
  return view.state === "stale" ? "top traders: the ranking is old (stale)" : null;
}
