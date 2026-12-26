// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// X-Ray: what the tape, the wallets list, Mirror / Fade and the liquidation zones need that is not
// drawing. The row filters, the address check of the watch form, the Smart Maker an order of the
// tape turns into (its side, its size from a dollar risk, its stop on the market's tick grid, and
// why it is refused), and the zones a price falls in. No DOM and no React in here, so it is tested
// on its own (tests/xray.test.mjs).

import { snapPx, tickAt } from "./chart.ts";
import { fmtCompact, fmtSignedBps, pxText } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";
import type { Market, Xray, XrayIntent, XrayMagnet, XrayPosition, XrayRow } from "./types";

// the settings

/** What Mirror and Fade risk when nothing else is set, USD, and how far the stop is from the price, %. */
export const DEFAULT_RISK_USD = 25;
export const DEFAULT_STOP_PCT = 0.6;
/** The stop distances the desk takes: tighter is inside the spread's noise, wider is no stop. */
export const MIN_STOP_PCT = 0.05;
export const MAX_STOP_PCT = 20;
/** The scanner's own limits (crates/hl-engines/src/xray.rs). */
export const MIN_BUDGET = 40;
export const MAX_BUDGET = 240;
export const WATCH_CAP = 200;
export const SCAN_MARKETS_CAP = 6;
export const MIN_PRINT_FLOOR_USD = 1_000;
export const MIN_POSITION_FLOOR_USD = 10_000;
/** What Hyperliquid allows an IP a minute, shared with trading. */
export const HOST_WEIGHT_PER_MIN = 1_200;
/** The HLP vault on mainnet. */
export const HLP_VAULT = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";

/** A number typed into a settings field: its value, `null` when empty or not above zero. */
export function positiveNumber(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

// the tape's rows

export type IntentFilter = "all" | "opens" | "closes" | "flips";

export const INTENT_FILTERS: readonly { id: IntentFilter; label: string; title: string }[] = [
  { id: "all", label: "All", title: "every order, including those whose account was not read yet" },
  { id: "opens", label: "Opens", title: "OPEN and ADD, long or short: the account's position grew" },
  { id: "closes", label: "Closes", title: "CLOSE, long or short: the account's position got smaller" },
  { id: "flips", label: "Flip/Liq", title: "FLIP / REVERSE and LIQUIDATION" },
];

export const isIntentFilter = (value: string): value is IntentFilter => INTENT_FILTERS.some((filter) => filter.id === value);

/** Whether an order with this intent is in the filter. An order whose account was not read yet (no intent) is in "all" only. */
export function intentMatches(filter: IntentFilter, intent: XrayIntent | null): boolean {
  if (filter === "all") return true;
  if (intent === null) return false;
  if (filter === "opens") return intent === "open_long" || intent === "add_long" || intent === "open_short" || intent === "add_short";
  if (filter === "closes") return intent === "close_long" || intent === "close_short";
  return intent === "flip" || intent === "liquidation";
}

/**
 * The size an order has to reach to be shown. The desk only sends orders of at least its own
 * `min_print_usd` (and, for a watched wallet, of $1,000), so a lower value cannot show more: it is
 * the desk's own limit, and "no filter" is 0.
 */
export function clientFloor(typed: string, serverMin: number): number {
  const value = positiveNumber(typed);
  return value !== null && value > serverMin ? value : 0;
}

/** The addresses of the accounts the user follows: the watch list and the vault members the desk named. */
export function watchedAddresses(xray: Pick<Xray, "config" | "whales">): Set<string> {
  const set = new Set<string>();
  for (const entry of xray.config.watch) set.add(entry.address.toLowerCase());
  for (const whale of xray.whales) if (whale.kind !== null || whale.vault !== null) set.add(whale.address.toLowerCase());
  return set;
}

/** Whether an order is a watched account's: a read row always is, a print by its address or the label the desk gave it. */
export function isWatchedRow(row: Pick<XrayRow, "source" | "taker" | "tag">, watched: ReadonlySet<string>): boolean {
  return row.source === "read" || watched.has(row.taker.toLowerCase()) || (row.tag !== null && row.tag !== "whale");
}

/** What an order did, in words, for the tooltip of its badge (the core sends its own label with a read order; this is for an estimate that has none). The badge itself is src/xrayTape.ts. */
export function intentLabel(intent: XrayIntent): string {
  switch (intent) {
    case "open_long":
      return "Open long";
    case "add_long":
      return "Add long";
    case "close_long":
      return "Close long";
    case "open_short":
      return "Open short";
    case "add_short":
      return "Add short";
    case "close_short":
      return "Close short";
    case "flip":
      return "Flip / reverse";
    case "liquidation":
      return "Liquidation";
  }
}

/** The full tooltip of a row: what it is, who, the size of the account's position before and after, the other side. */
export function rowTitle(row: XrayRow, label: string | null, fmtSz: (sz: number) => string): string {
  const lines = [`${row.source === "read" ? "position change seen between two reads" : `${row.prints} print${row.prints === 1 ? "" : "s"} of one taker order`}: ${row.buy ? "buyer" : "seller"} ${Math.round(row.usd).toLocaleString("en-US")} USD at ${pxText(row.px)}`];
  if (label) lines.push(`${label}${row.intent !== null && !row.confirmed ? " (estimated from the last read: not confirmed yet)" : ""}`);
  else lines.push(row.intent === null ? "the account was not read yet" : "");
  if (row.before_szi !== null && row.after_szi !== null) lines.push(`position ${fmtSz(row.before_szi)} -> ${fmtSz(row.after_szi)}`);
  if (row.maker) lines.push(`largest account on the other side: ${row.maker}, ${row.usd > 0 ? Math.round((row.maker_usd / row.usd) * 100) : 0}% of the order`);
  lines.push(`taker ${row.taker}`);
  return lines.filter((line) => line !== "").join("\n");
}

// the watch form

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function isAddress(text: string): boolean {
  return ADDRESS.test(text.trim());
}

/** Why an address cannot be added to the watch list; null when it can. */
export function watchProblem(address: string, listed: readonly { address: string }[]): string | null {
  const text = address.trim();
  if (text === "") return "paste the account's address";
  if (!isAddress(text)) return "an address is 0x and 40 hex digits";
  if (listed.length >= WATCH_CAP && !listed.some((entry) => entry.address.toLowerCase() === text.toLowerCase())) return `at most ${WATCH_CAP} watched wallets`;
  return null;
}

/** The settings a form holds, or why the desk would refuse them. */
export function settingsProblem(minPrint: string, minPosition: string, budget: number): string | null {
  const print = positiveNumber(minPrint);
  if (print === null || print < MIN_PRINT_FLOOR_USD) return `the print size to look into is at least $${MIN_PRINT_FLOOR_USD.toLocaleString("en-US")}`;
  const position = positiveNumber(minPosition);
  if (position === null || position < MIN_POSITION_FLOOR_USD) return `the whale position size is at least $${MIN_POSITION_FLOOR_USD.toLocaleString("en-US")}`;
  if (!Number.isInteger(budget) || budget < MIN_BUDGET || budget > MAX_BUDGET) return `the budget is ${MIN_BUDGET} to ${MAX_BUDGET} weight a minute`;
  return null;
}

// Mirror and Fade

export type FollowMode = "mirror" | "fade";

/** The Smart Maker form's fields an order of the tape fills in (the form itself lives in store.ts). */
export interface FollowBase {
  sizing: "usd" | "size" | "risk" | "risk_pct";
  usd: string;
  coins: string;
  risk: string;
  riskPct: string;
  entryPx: string;
  stop: string;
  tpPx: string;
  leverage: string;
  offset: number;
  maxChase: string;
  slice: string;
  reduceOnly: boolean;
  shield: boolean;
  stealth: boolean;
  split: boolean;
  strict: boolean;
  stopDraft: { on: boolean; mode: string; stop: string; tp: string };
}

export interface FollowInput<F extends FollowBase> {
  row: Pick<XrayRow, "coin" | "buy">;
  mode: FollowMode;
  /** the risk and the stop distance as typed in the X-Ray settings */
  riskText: string;
  stopPctText: string;
  /** the market's price now (its mid); the stop is measured from it */
  price: number | undefined;
  market: Pick<Market, "coin" | "sz_decimals" | "px_max_decimals" | "kind" | "name"> | undefined;
  /** the Smart Maker form as it stands: its execution tuning is kept */
  base: F;
  /** why the market's data cannot be trusted now */
  stale?: string;
}

export type FollowOrder<F extends FollowBase> =
  | { ok: true; coin: string; isBuy: boolean; riskUsd: number; stopPct: number; stopPx: number; /** the most the risk can size at that stop, USD (the core's size is a little under it: fees and a slippage buffer) */ ceilingUsd: number; form: F }
  | { ok: false; reason: string };

/** The side of the Smart Maker: Mirror goes the way the order went, Fade the other way. */
export function followSide(rowBuy: boolean, mode: FollowMode): boolean {
  return mode === "mirror" ? rowBuy : !rowBuy;
}

/**
 * The stop of a Smart Maker at `pct` percent from `price`, on the market's tick grid and never
 * nearer than asked: a buy's stop is rounded down, a sell's up. 0 when the price or the distance is unusable.
 */
export function stopPrice(price: number, isBuy: boolean, pct: number, szDecimals: number, pxMax: number): number {
  if (!(price > 0) || !Number.isFinite(price) || !(pct > 0) || !Number.isFinite(pct)) return 0;
  const raw = price * (1 + ((isBuy ? -1 : 1) * pct) / 100);
  if (!(raw > 0)) return 0;
  const tick = tickAt(raw, szDecimals, pxMax);
  const steps = isBuy ? Math.floor(raw / tick + 1e-9) : Math.ceil(raw / tick - 1e-9);
  const decimals = Math.max(0, Math.round(-Math.log10(tick)));
  const stop = Number((steps * tick).toFixed(decimals));
  return stop > 0 ? stop : snapPx(raw, szDecimals, pxMax);
}

/**
 * The Smart Maker an order of the tape turns into, or why it cannot. The size is the form's own
 * risk sizing (`Risk $` against the stop-loss price, `/api/order/plan`), and the stop goes to the
 * exchange with the order like the form's own stop-loss does: nothing here sizes or sends by itself.
 */
export function followOrder<F extends FollowBase>(input: FollowInput<F>): FollowOrder<F> {
  const { row, mode, market } = input;
  const what = mode === "mirror" ? "Mirror" : "Fade";
  if (!market) return { ok: false, reason: `${what}: ${row.coin} is not a market of this network` };
  const name = market.name || market.coin;
  if (market.kind === "spot") return { ok: false, reason: `${what}: ${name} is a spot market: the stop that sizes the order is for perps` };
  if (input.stale) return { ok: false, reason: `${what}: stale data on ${name} (${input.stale}): the stop would be measured from a frozen price` };
  const riskUsd = positiveNumber(input.riskText);
  if (riskUsd === null) return { ok: false, reason: `${what}: enter the risk in dollars (X-Ray settings, Risk $)` };
  const stopPct = positiveNumber(input.stopPctText);
  if (stopPct === null || stopPct < MIN_STOP_PCT || stopPct > MAX_STOP_PCT) return { ok: false, reason: `${what}: the stop is ${MIN_STOP_PCT}% to ${MAX_STOP_PCT}% from the price (it is ${input.stopPctText.trim() || "empty"})` };
  const price = input.price;
  if (!(price && price > 0)) return { ok: false, reason: `${what}: ${name} has no price yet` };
  const isBuy = followSide(row.buy, mode);
  const szd = market.sz_decimals;
  const pxMax = market.px_max_decimals ?? 6;
  const stopPx = stopPrice(price, isBuy, stopPct, szd, pxMax);
  const tick = tickAt(price, szd, pxMax);
  if (!(stopPx > 0) || Math.abs(price - stopPx) < tick - 1e-12 || (isBuy ? stopPx >= price : stopPx <= price)) {
    return { ok: false, reason: `${what}: a stop ${stopPct}% from ${name}'s price is not a price the market can take (the tick is ${tick})` };
  }
  const ceilingUsd = riskUsd / (Math.abs(price - stopPx) / price);
  if (ceilingUsd < MIN_ORDER_USD) {
    return { ok: false, reason: `${what}: a risk of $${riskUsd} at a ${stopPct}% stop is at most $${ceilingUsd.toFixed(2)} of size, under Hyperliquid's $${MIN_ORDER_USD} minimum: raise the risk or tighten the stop` };
  }
  const form: F = {
    ...input.base,
    sizing: "risk",
    risk: String(riskUsd),
    entryPx: "",
    stop: String(stopPx),
    tpPx: "",
    // an order of the tape opens a position: no reduce-only, no split across deployers, no slices
    reduceOnly: false,
    split: false,
    slice: "",
    stealth: false,
    stopDraft: { ...input.base.stopDraft, on: true },
  };
  return { ok: true, coin: market.coin, isBuy, riskUsd, stopPct, stopPx, ceilingUsd, form };
}

/** What a Mirror or Fade button says in its tooltip: the Smart Maker it makes, and whether it starts at once or waits for START. */
export function followHint(mode: FollowMode, rowBuy: boolean, symbol: string, riskText: string, oneClick: boolean): string {
  return `${mode === "mirror" ? "Mirror" : "Fade"}: a Smart Maker ${followSide(rowBuy, mode) ? "Buy" : "Sell"} on ${symbol}, sized by ${riskText}, with its stop on the exchange. ${oneClick ? "1-click is unlocked: it starts at once." : "It fills the Smart Maker form in and waits for START."}`;
}

/** What a started Mirror / Fade says in its toast. */
export function followToast(mode: FollowMode, isBuy: boolean, name: string, id: number, notionalUsd: number, riskUsd: number, stopPx: number, fmtPx: (px: number) => string): string {
  return `${mode === "mirror" ? "Mirror" : "Fade"}: Smart Maker #${id} started · ${isBuy ? "Buy" : "Sell"} ${name} $${Math.round(notionalUsd).toLocaleString("en-US")} · risk $${riskUsd} · Exchange stop ${fmtPx(stopPx)}`;
}

// Mirror and Fade from a dossier: the Order Entry form is filled in and nothing is sent

/** What the Order Entry form holds of a size (store.ts, MakerForm). */
export interface PrefillForm {
  sizing: "usd" | "size" | "risk" | "risk_pct";
  usd: string;
  coins: string;
  risk: string;
  riskPct: string;
  stop: string;
}

export interface PrefillInput {
  /** the market of the account's position, and whether the account is long there */
  coin: string;
  long: boolean;
  mode: FollowMode;
  /** the market as this desk lists it; undefined when it does not */
  market: Pick<Market, "coin" | "kind" | "name"> | undefined;
  /** whether the market list of this network has arrived */
  marketsLoaded: boolean;
  network: string;
  /** the market the desk has selected: a size in coins and a stop price in the form belong to it */
  selectedCoin: string | null;
  form: PrefillForm;
  /** the size a new order starts with (Setup, Risk & Execution), for a form whose own size cannot be carried over */
  defaults: { usd: string };
  /** this window is a pop-out: the Order Entry form is in the desk's own window */
  popout?: boolean;
}

export type Prefill =
  | { ok: true; coin: string; isBuy: boolean; name: string; /** what goes into the form besides the market and the side */ patch: Partial<PrefillForm> & { reduceOnly: false; split: false }; /** the size as the toast says it */ size: string; toast: string }
  | { ok: false; /** the whole sentence, for the tooltip */ reason: string; /** a few words, shown next to the button */ short: string };

const money = (text: string) => `$${Number(text).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/**
 * What Mirror (the account's side) or Fade (the other side) of a position puts into the Order Entry form: the
 * market, the side and a size of the user's own - the size the form already holds, in the mode it holds it, never
 * the account's. A size in coins typed for another market is not carried over (30 HYPE is not 30 BTC): the form
 * goes back to its notional. Nothing here sends: the form waits for its own START. Where the form cannot take
 * the market, the reason is said instead.
 */
export function followPrefill(input: PrefillInput): Prefill {
  const { market, form, mode } = input;
  if (input.popout) return { ok: false, short: "the order panel is in the desk window", reason: "Mirror and Fade fill in the Order panel, and that panel is in the desk's main window, not in this pop-out" };
  if (!input.marketsLoaded) return { ok: false, short: "markets not loaded", reason: "the market list has not loaded here yet: try again in a moment" };
  if (!market) return { ok: false, short: "not on this network", reason: `${symbolOnly(input.coin)} is not a market of this network (${input.network})` };
  const name = market.name || market.coin;
  if (market.kind === "spot") return { ok: false, short: "spot market", reason: `${name} is a spot market: Mirror and Fade open a perp position` };
  const isBuy = followSide(input.long, mode);
  const side = isBuy ? "Buy" : "Sell";
  const sameMarket = input.selectedCoin === market.coin;
  const usd = positiveNumber(form.usd) !== null ? form.usd.trim() : positiveNumber(input.defaults.usd) !== null ? input.defaults.usd.trim() : "1000";
  const patch: Partial<PrefillForm> & { reduceOnly: false; split: false } = { reduceOnly: false, split: false };
  let size = money(usd);
  let whatNext = "check it and press its button";
  if (form.sizing === "size" && sameMarket && positiveNumber(form.coins) !== null) {
    size = `size ${form.coins.trim()}`;
  } else if (form.sizing === "risk" && positiveNumber(form.risk) !== null) {
    size = `risk ${money(form.risk)}`;
    if (!sameMarket || positiveNumber(form.stop) === null) whatNext = "set the stop, check it and press its button";
  } else if (form.sizing === "risk_pct" && positiveNumber(form.riskPct) !== null) {
    size = `risk ${form.riskPct.trim()}% of equity`;
    if (!sameMarket || positiveNumber(form.stop) === null) whatNext = "set the stop, check it and press its button";
  } else {
    // a notional, the form's own or the default: the one size that means the same on every market
    patch.sizing = "usd";
    patch.usd = usd;
  }
  return { ok: true, coin: market.coin, isBuy, name, patch, size, toast: `Order panel set: ${side} ${name} ${size} - ${whatNext}` };
}

/** What a dossier's Mirror or Fade button says in its tooltip. */
export function prefillHint(mode: FollowMode, long: boolean, name: string): string {
  const isBuy = followSide(long, mode);
  return `${mode === "mirror" ? "Mirror (Follow)" : "Fade"}: the account is ${long ? "long" : "short"} ${name}, so this sets the Order panel to ${isBuy ? "Buy" : "Sell"} ${name} with your own size (the panel's, never the account's). Nothing is sent: check the panel and press its button.`;
}

const symbolOnly = (coin: string) => (coin.includes(":") ? coin.slice(coin.indexOf(":") + 1) : coin);

// zones

/** The zones of the selected market, only for the market the chart or the book shows. */
export function zonesFor(xray: Pick<Xray, "coin" | "magnets"> | null | undefined, coin: string): readonly XrayMagnet[] {
  return xray && xray.coin === coin ? xray.magnets : NO_ZONES;
}

export const NO_ZONES: readonly XrayMagnet[] = [];

/**
 * The zone a price row belongs to: the row stands for the prices half a tick either side of it, and
 * a zone is its liquidation prices from `lo` to `hi`. The zone the row meets with the most notional, if any.
 */
export function zoneAtPrice(zones: readonly XrayMagnet[], px: number, tick: number): XrayMagnet | null {
  let best: XrayMagnet | null = null;
  const from = px - tick / 2;
  const to = px + tick / 2;
  for (const zone of zones) {
    if (zone.lo < to && zone.hi >= from && (best === null || zone.notional_usd > best.notional_usd)) best = zone;
  }
  return best;
}

/** "$12.4M · 7 · -184 bps": the notional, the wallets and how far from the price, as the chart's edge label writes it. */
export function zoneLabel(zone: XrayMagnet): string {
  return `$${fmtCompact(zone.notional_usd)} · ${zone.wallets} · ${fmtSignedBps(zone.distance_bps, 0)}`;
}

/** What a zone says in a tooltip: whose positions, how much, where. */
export function zoneLines(zone: XrayMagnet, fmtPx: (px: number) => string): string[] {
  return [
    `${zone.side === "long" ? "Longs" : "Shorts"} liquidated here`,
    `$${Math.round(zone.notional_usd).toLocaleString("en-US")} in ${zone.wallets} wallet${zone.wallets === 1 ? "" : "s"}`,
    `${fmtSignedBps(zone.distance_bps, 0)} from the price`,
    zone.lo === zone.hi ? fmtPx(zone.lo) : `${fmtPx(zone.lo)} - ${fmtPx(zone.hi)}`,
    "positions X-Ray has read, not the whole market",
  ];
}

/** The accounts the zones hold: the wallets of each zone added up (an account has one position per market). */
export function zoneAccounts(zones: readonly XrayMagnet[]): number {
  return zones.reduce((sum, zone) => sum + zone.wallets, 0);
}

/** The legend line of a chart that draws zones, so nobody takes them for exchange data. */
export function zoneLegend(accounts: number): string {
  return `magnets: positions read by X-Ray, ${accounts} account${accounts === 1 ? "" : "s"}`;
}

/** The age of a read as a short phrase: "12 s", "3 min", "never". */
export function readAge(readMs: number | null, now: number): string {
  if (readMs === null) return "not read";
  const seconds = Math.max(0, Math.round((now - readMs) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

/** Seconds left of a pause after an HTTP 429, 0 when there is none. */
export function pauseLeft(pausedUntil: number | null, now: number): number {
  return pausedUntil !== null && pausedUntil > now ? Math.ceil((pausedUntil - now) / 1000) : 0;
}

/**
 * Whether the zones can be drawn for a chart of `coin`: "ok", "waiting" (no X-Ray message yet),
 * "off" (the scanner is switched off) or "other:ETH" (X-Ray reads the selected market only).
 */
export function magnetState(xray: Pick<Xray, "coin" | "status"> | null, coin: string): string {
  if (!xray) return "waiting";
  if (xray.coin !== coin) return `other:${xray.coin}`;
  return xray.status.enabled ? "ok" : "off";
}

/** What the chart's legend says when the zones cannot be drawn (null when they can). */
export function magnetNote(state: string): string | null {
  if (state === "ok") return null;
  if (state === "waiting") return "magnets: waiting for X-Ray";
  if (state === "off") return "magnets: X-Ray is off (switch it on in X-RAY, WALLETS)";
  return `magnets: X-Ray reads the selected market only (${state.slice("other:".length)})`;
}

/** An account's position on the market as one line: "LONG 12.4 @ 3,512.0 · liq 3,201.5 · 10x cross". */
export function positionLine(position: XrayPosition | null, fmtPx: (px: number) => string, fmtSz: (sz: number) => string): string {
  if (!position) return "no position";
  const side = position.szi > 0 ? "Long" : "Short";
  const liq = position.liquidation_px === null ? "no liquidation price" : `liq ${fmtPx(position.liquidation_px)}`;
  return `${side} ${fmtSz(Math.abs(position.szi))} @ ${fmtPx(position.entry_px)} · ${liq} · ${Number.isInteger(position.leverage) ? position.leverage : position.leverage.toFixed(1)}x ${position.cross ? "cross" : "isolated"}`;
}

/**
 * The X-Ray view the core pushed, with every part that did not change since the last one kept as it
 * was (the same object): a panel that reads only the zones does not render for a new read of the budget.
 */
export function mergeXray(before: Xray | null, next: Xray): Xray {
  const keep = <K extends keyof Xray>(key: K): Xray[K] => (before && JSON.stringify(before[key]) === JSON.stringify(next[key]) ? before[key] : next[key]);
  const merged: Xray = {
    coin: next.coin,
    mid: next.mid ?? null,
    network: next.network,
    note: next.note ?? null,
    rows: keep("rows"),
    magnets: keep("magnets"),
    whales: keep("whales"),
    status: keep("status"),
    config: keep("config"),
    scan_markets: keep("scan_markets"),
  };
  // nothing changed at all: the same view
  return before && (Object.keys(merged) as (keyof Xray)[]).every((key) => before[key] === merged[key]) ? before : merged;
}
