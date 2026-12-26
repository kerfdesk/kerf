// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ticket of the new desk (v1.3): what its one line of cost says and when its Taker is refused. Pure: no page, no store. The
// figures are the cost module's (src/cost.ts), the same calculation the reconciliation and the MCP tools use.

import { bpsOf, costFeesUsd, costTotalUsd, estimate, feeBps, feesAtRates, feesTotalUsd, kerfBps, ratesOf, type Method, type RatesBps } from "./cost.ts";
import type { Urgency } from "./deskShell.ts";
import { fmtFixed } from "./format.ts";
import type { MakerForm } from "./store.ts";
import type { OrderPlan } from "./types.ts";
import { MODEL, PLANS, TWAP_DEFAULT_S, ways, type Flow, type Model, type Way, type WayKind, type Ways } from "./estimate.ts";

/** How the ticket sends the order: the Smart Maker (post-only, re-quoted) or a market order through the touch. */
export type TicketMethod = "maker" | "taker";

/** The cost module's method of a ticket method: the person's Smart Maker or their market order, and neither carries KERF's fee. */
export const costMethod = (method: TicketMethod): Method => (method === "taker" ? "taker" : "maker");

/** What the book says about an order of the ticket's size (`/api/impact`). */
export interface TicketBook {
  mid: number;
  /** where a post-only order would rest */
  maker_px: number;
  /** the average price of a sweep of the size */
  sweep_vwap: number;
  /** the readings of the market's flow meter for the order's side; absent or null while there are none */
  flow?: Flow | null;
  /** the queue model the desk works with (its own fit); absent from a core that does not say - the tapes' model then */
  model?: Model | null;
}

export interface TicketCost {
  method: Method;
  /** fees and the price against the mid, together; the fees alone while the book is not read */
  usd: number;
  bps: number | null;
  feesUsd: number;
  feeBps: number;
  /** KERF's part of the fee rate */
  kerfBps: number;
  /** the fill's price against the mid now: above zero it costs, below zero a resting order earns its half of the spread; null while the book is not read */
  priceUsd: number | null;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The cost of the ticket's order as it stands: `size` coins worth `usd`, sent by `method`, at these rates, into this book. Null
 * without a size or without rates (nothing honest to say).
 */
export function ticketCost(input: { method: TicketMethod; isBuy: boolean; size: number; usd: number; rates: RatesBps | null; book: TicketBook | null }): TicketCost | null {
  const { rates, book } = input;
  if (!rates || !(input.size > 0) || !(input.usd > 0)) return null;
  const method = costMethod(input.method);
  const rate = feeBps(method, rates);
  const kerf = kerfBps(method, rates);
  const fillPx = book ? (input.method === "taker" ? book.sweep_vwap : book.maker_px) : NaN;
  if (book && finite(book.mid) && book.mid > 0 && finite(fillPx) && fillPx > 0) {
    const cost = estimate(input.isBuy, input.size, book.mid, fillPx, method, ratesOf(rates));
    const total = costTotalUsd(cost);
    return { method, usd: total, bps: bpsOf(total, cost.notionalUsd), feesUsd: costFeesUsd(cost), feeBps: rate, kerfBps: kerf, priceUsd: cost.slippageUsd };
  }
  const fees = feesTotalUsd(method === "taker" ? feesAtRates(input.usd, rates.takerBps / 10_000, 0) : feesAtRates(input.usd, rates.makerBps / 10_000, kerf / 10_000));
  return { method, usd: fees, bps: bpsOf(fees, input.usd), feesUsd: fees, feeBps: rate, kerfBps: kerf, priceUsd: null };
}

/** Dollars of a cost: cents from ten cents up, a third decimal under it; a gain is written with its minus. */
export function costUsdText(usd: number): string {
  const abs = Math.abs(usd);
  const digits = abs >= 0.095 || abs < 0.0005 ? 2 : 3;
  // thousands grouped as everywhere else on the ticket ("$8,110.37", not "$8110.37")
  const text = abs.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${usd < 0 && Number(text.replace(/,/g, "")) > 0 ? "-" : ""}$${text}`;
}

/** The decimals `costUsdText` writes a figure with. */
const costDigits = (usd: number): number => (Math.abs(usd) >= 0.095 || Math.abs(usd) < 0.0005 ? 2 : 3);

/** The parts of a cost card's figure, in the units of its last decimal: they add up to `total` as written. */
export interface CostSum {
  digits: number;
  fee: number;
  /** half the spread: a minus when the order rests at the best price of its side and saves it */
  half: number;
  /** what the price part holds past half the spread: the book past its best price, the price moving while a maker waits; 0 when there is none */
  move: number;
  total: number;
  /** the order takes (a market order, a Smart Maker whose middle outcome is to take) */
  taking: boolean;
}

/**
 * How the figure of a cost card adds up (L-18): "costs $0.13" stood over "Hyperliquid fee $0.15" and the two read as a mistake. The cost is
 * counted from the middle of the book: a Smart Maker rests at the best price of its side, half the spread better than the middle, so its
 * cost is the fee less half the spread; a market order pays the fee and half the spread. Every part is from the fields the card's figure
 * is (`way.usd`, `way.feesUsd`, `way.priceUsd`) and the book the estimate was made from; the parts are rounded so that what is written
 * adds up to the figure on the card, to its last decimal. `takerFeesUsd`: the fees of the market order of the same size, which tell a
 * Smart Maker that takes from one that rests.
 */
export function costSum(way: Pick<Way, "way" | "usd" | "feesUsd" | "priceUsd">, book: Pick<TicketBook, "mid" | "maker_px">, size: number, takerFeesUsd: number): CostSum {
  const digits = costDigits(way.usd);
  const unit = 10 ** digits;
  // rounded as the card writes a figure (`costUsdText`: by its size, a half away from nothing), so the total here is the figure there
  const round = (usd: number): number => Math.sign(usd) * Math.round(Number(Math.abs(usd).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })) * unit);
  const spread = Math.abs(book.mid - book.maker_px) * size;
  const taking = way.way === "taker" || (way.priceUsd > 0 && way.feesUsd >= takerFeesUsd - 1e-9);
  // a resting order is half the spread better than the middle; an order that takes pays it, and no more of the price part than there is
  const half = taking ? Math.min(spread, Math.max(way.priceUsd, 0)) : -spread;
  const total = round(way.usd);
  const fee = round(way.feesUsd);
  const move = round(way.priceUsd - half);
  return { digits, fee, half: total - fee - move, move, total, taking };
}

/**
 * The sum in words: "Fee $0.15, half the spread saved -$0.02, total $0.13" for a Smart Maker, "Fee $0.45, half the spread +$0.02, total
 * $0.47" for a market order. A price part past half the spread is a line of its own, between the two.
 */
export function costSumText(sum: CostSum, way: WayKind): string {
  const usd = (units: number): string => `$${(Math.abs(units) / 10 ** sum.digits).toLocaleString("en-US", { minimumFractionDigits: sum.digits, maximumFractionDigits: sum.digits })}`;
  const signed = (units: number): string => `${units < 0 ? "-" : "+"}${usd(units)}`;
  const total = `${sum.total < 0 ? "-" : ""}${usd(sum.total)}`;
  const half = sum.half === 0 ? `half the spread ${usd(0)}` : sum.taking ? `half the spread ${signed(sum.half)}` : `half the spread saved ${signed(sum.half)}`;
  if (sum.move === 0) return `Fee ${usd(sum.fee)}, ${half}, total ${total}`;
  const move = way === "taker" ? "The book past its best price" : sum.taking ? "The price moving before it takes" : "The price moving while it waits";
  return `Fee ${usd(sum.fee)}, ${half}\n${move} ${signed(sum.move)}\nTotal ${total}`;
}

/** What the cost is made of, for its tooltip. */
export function costLineTitle(cost: TicketCost | null, method: TicketMethod): string {
  if (!cost) return "The cost of this order: fees and the price against the mid. It is worked out once the order has a size.";
  const fee = `Fees ${costUsdText(cost.feesUsd)} (${cost.feeBps.toFixed(2)} bps${cost.kerfBps > 0 ? `, ${cost.kerfBps.toFixed(2)} of them KERF's` : method === "taker" ? ", a market order carries no KERF fee" : ", a Smart Maker carries no KERF fee"})`;
  const price =
    cost.priceUsd == null
      ? "The price against the mid is added once the book is read."
      : method === "taker"
        ? `Price against the mid ${costUsdText(cost.priceUsd)}: half the spread and the depth a market order of this size takes.`
        : `Price against the mid ${costUsdText(cost.priceUsd)}: a post-only order rests on its side of the spread, if it fills.`;
  return `${fee}. ${price}`;
}

/** A percent typed into the size field: above zero, at most 100; null for anything else. */
/** A quick size as its button says it: $100, $500, $1k, $2.5k, $1.5m. */
export function quickSizeLabel(usd: number): string {
  const short = (value: number) => String(Math.round(value * 10) / 10);
  if (usd >= 1_000_000) return `$${short(usd / 1_000_000)}m`;
  if (usd >= 1_000) return `$${short(usd / 1_000)}k`;
  return `$${short(usd)}`;
}

/** The size typed, as a quick size can keep it: a number of dollars within the bounds, else null. */
export function quickSizeOf(text: string, min: number, max: number): number | null {
  const usd = Number(text.replace(/[, ]/g, ""));
  return text.trim() !== "" && Number.isFinite(usd) && usd >= min && usd <= max ? Math.round(usd * 100) / 100 : null;
}

/** A size in dollars as a percent of the buying power, as the field writes it: tenths, and one figure under a tenth. "" while either is not known. */
export function pctOfPower(usd: number, power: number | null): string {
  if (power === null || !(power > 0) || !(usd > 0)) return "";
  const pct = (usd / power) * 100;
  return String(pct >= 0.1 ? Math.round(pct * 10) / 10 : Number(pct.toPrecision(1)));
}

export function typedPct(text: string): number | null {
  const value = Number(text);
  return text.trim() !== "" && Number.isFinite(value) && value > 0 && value <= 100 ? value : null;
}

/** An order as the palette has shown it (`marketEstimate`): the market, the form and the size it is sent with. */
export interface ShownOrder {
  coin: string;
  form: MakerForm;
  size: { usd: number | null; size: number | null };
  plan: OrderPlan | null;
}

/** What a market order of the form would send, for the palette's confirmation (the execution hotkeys are off). */
export interface MarketEstimate {
  name: string;
  isBuy: boolean;
  /** coins; null while the price is not read */
  size: number | null;
  szDecimals: number;
  usd: number;
  cost: TicketCost | null;
  reduceOnly: boolean;
  live: boolean;
  /** the order itself, as it goes when it is confirmed (hotkeyActions.ts) */
  order: ShownOrder;
}

/** The rows of the confirmation: the side, the size, how it is sent, what it costs in dollars. */
export function marketConfirmRows(estimate: MarketEstimate): [string, string][] {
  const coins = estimate.size != null && estimate.size > 0 ? `${estimate.size.toFixed(estimate.szDecimals)} ${estimate.name} · ` : "";
  const usd = `$${estimate.usd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  return [
    ["Side", `${estimate.isBuy ? "Buy" : "Sell"}${estimate.reduceOnly ? " · reduce-only" : ""}`],
    ["Size", `${coins}${usd}`],
    ["Method", "Market: right now, at the best prices of the book, within the slippage cap"],
    ["Cost", estimate.cost ? `~${costUsdText(estimate.cost.usd)}${estimate.cost.bps != null ? ` · ${fmtFixed(estimate.cost.bps, 1)} bps` : ""} (fees ${costUsdText(estimate.cost.feesUsd)}${estimate.cost.priceUsd != null ? `, price ${costUsdText(estimate.cost.priceUsd)}` : ""})` : "not known yet: the fee rates are not read"],
    ["Goes to", estimate.live ? "LIVE: a real order on Hyperliquid" : "PAPER: a simulated order"],
  ];
}

// ---- the estimate: three ways of sending the order (src/estimate.ts) ----

/**
 * The three ways of sending the ticket's order as it stands: a market order, a Smart Maker of the desk's urgency and a
 * Passive TWAP. Null without a size, rates or a book (the plain cost line says what can be said then).
 */
export function ticketWays(input: { isBuy: boolean; size: number; rates: RatesBps | null; book: TicketBook | null; urgency: Urgency; twapS?: number }): Ways | null {
  const { rates, book } = input;
  if (!rates || !book || !(input.size > 0)) return null;
  return ways({ isBuy: input.isBuy, size: input.size, mid: book.mid, makerPx: book.maker_px, sweepPx: book.sweep_vwap, rates: ratesOf(rates), flow: book.flow ?? null, plan: PLANS[input.urgency], twapS: input.twapS ?? TWAP_DEFAULT_S }, book.model ?? MODEL);
}

/** A time as the estimate says it: "now", "~4 s", "~25 s", "~5 min"; null when it is not known. */
export function wayTimeText(way: Pick<Way, "medianS">): string | null {
  const s = way.medianS;
  if (s == null || !Number.isFinite(s)) return null;
  if (s < 0.5) return "now";
  if (s < 9.5) return `~${Math.max(1, Math.round(s))} s`;
  if (s < 90) return `~${Math.round(s / 5) * 5} s`;
  return `~${Math.round(s / 60)} min`;
}

/** The wait for a maker's fill in words, for the card over the button: "about 25 s", "about 5 min", "at once"; null when it is not known. */
export function wayWaitText(way: Pick<Way, "medianS">): string | null {
  const text = wayTimeText(way);
  return text === null ? null : text === "now" ? "at once" : text.replace("~", "about ");
}

/** A chance as the estimate says it: "80%"; null when it is not known. */
export function wayChanceText(way: Pick<Way, "chance">): string | null {
  return way.chance == null || !Number.isFinite(way.chance) ? null : `${Math.round(Math.max(0, Math.min(1, way.chance)) * 100)}%`;
}

const WAY_NAME: Readonly<Record<WayKind, string>> = { taker: "Market", smart_maker: "Smart Maker", twap: "TWAP" };

/**
 * The ticket's line: "Smart Maker ≈ $0.21 · ~25 s · 80% | taker $0.45" for a Maker, "Market ≈ $0.45 · now | Smart Maker $0.21"
 * for a Taker. The time and the chance are left out while the desk has read too little of the tape.
 */
export function estimateLineText(all: Ways, method: TicketMethod): string {
  const [mine, other] = method === "taker" ? [all.taker, all.smartMaker] : [all.smartMaker, all.taker];
  const parts = [`${WAY_NAME[mine.way]} ≈ ${costUsdText(mine.usd)}`];
  const time = wayTimeText(mine);
  if (time) parts.push(time);
  const chance = method === "taker" ? null : wayChanceText(mine);
  if (chance) parts.push(chance);
  return `${parts.join(" · ")} | ${method === "taker" ? "Smart Maker" : "taker"} ${costUsdText(other.usd)}`;
}

const URGENCY_WORD: Readonly<Record<Urgency, string>> = { passive: "Passive", normal: "Normal", urgent: "Urgent", now: "Now" };

/** One way in words, for a tooltip. */
function wayWords(way: Way, name: string): string {
  const bps = way.bps != null ? ` (${fmtFixed(way.bps, 1)} bps)` : "";
  const made = `fees ${costUsdText(way.feesUsd)}, price against the mid ${costUsdText(way.priceUsd)}`;
  const range = way.p25Usd != null && way.p75Usd != null ? ` Half of such orders cost between ${costUsdText(way.p25Usd)} and ${costUsdText(way.p75Usd)}.` : "";
  const time = way.way === "taker" ? "" : way.medianS != null ? ` Half are done within ${(wayTimeText(way) ?? "").replace("~", "")}.` : "";
  const chance = way.way === "smart_maker" && way.chance != null && way.withinS != null ? ` ${wayChanceText(way)} fill as a maker within ${Math.round(way.withinS)} s.` : "";
  return `${name}: about ${costUsdText(way.usd)}${bps} - ${made}.${range}${time}${chance}`;
}

/** What the line is made of, for its tooltip: an estimate, said as one. */
export function estimateLineTitle(all: Ways, method: TicketMethod, urgency: Urgency): string {
  const maker = wayWords(all.smartMaker, `Smart Maker, urgency ${URGENCY_WORD[urgency]}`);
  const taker = wayWords(all.taker, "A market order now");
  const tape = all.smartMaker.chance == null && urgency !== "now" ? " The time and the chance appear once the desk has read a minute of this market's tape." : "";
  return `An estimate, not a quote. ${method === "taker" ? `${taker} ${maker}` : `${maker} ${taker}`} From the book now, your fee rates and the tape of the last minute.${tape} Click for the three ways side by side.`;
}

/** One row of the three ways under the line. */
export interface WayRow {
  kind: WayKind;
  name: string;
  usd: string;
  bps: string;
  /** "now", "~25 s", "—" */
  time: string;
  /** "80%", "—" */
  chance: string;
  /** "$0.17 – $0.38", or "" when the spread is not known */
  range: string;
  cheapest: boolean;
  /** the way the ticket's method sends the order */
  chosen: boolean;
  title: string;
}

/** The three ways as rows: a market order, the Smart Maker at the desk's urgency, a Passive TWAP. */
export function wayRows(all: Ways, method: TicketMethod, urgency: Urgency, twapS: number = TWAP_DEFAULT_S): WayRow[] {
  const twapName = `TWAP ${twapS >= 60 ? `${Math.round(twapS / 60)} min` : `${Math.round(twapS)} s`}`;
  const rows: [Way, string, string][] = [
    [all.taker, "Market", "A market order now"],
    [all.smartMaker, `Smart Maker · ${URGENCY_WORD[urgency]}`, `Smart Maker, urgency ${URGENCY_WORD[urgency]}`],
    [all.twap, twapName, `A Passive TWAP over ${twapName.slice(5)}`],
  ];
  return rows.map(([way, name, words]) => ({
    kind: way.way,
    name,
    usd: costUsdText(way.usd),
    bps: way.bps != null ? `${fmtFixed(way.bps, 1)} bps` : "—",
    time: wayTimeText(way) ?? "—",
    chance: way.way === "twap" ? "—" : (wayChanceText(way) ?? "—"),
    range: way.p25Usd != null && way.p75Usd != null ? `${costUsdText(way.p25Usd)} – ${costUsdText(way.p75Usd)}` : "",
    cheapest: all.cheapest === way.way,
    chosen: way.way === (method === "taker" ? "taker" : "smart_maker"),
    title: `An estimate. ${wayWords(way, words)}`,
  }));
}
