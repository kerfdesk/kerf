// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order ticket's summary, the block right above its action button: the size in coins and in
// dollars, the margin the order takes at the market's leverage, what is at risk if the stop fills,
// and the fee edge of a maker fill over a taker fill at the rates this account pays. And the words
// on the action button itself. One fee model for the ticket, the READY TO EXECUTE card and the
// tests, and it is the page's cost module (src/cost.ts, the port of the core's): an algorithm's
// post-only order pays the maker rate and KERF's builder fee, a manual order (a limit or a market
// order of the person's own) pays the exchange alone, and each is set against the plain taker
// fee. No DOM and no React in here, so it is tested on its own (tests/ticket.test.mjs).

// with its extension, so node --test loads these modules as they are
import { stopWord } from "./stopWord.ts";
import { MANUAL_NO_FEE, carriesKerfFee, exchangeBps, feeBps, kerfBps, type Method } from "./cost.ts";
import { fmtFixed, fmtSizeUsd, fmtUsd, rounded } from "./format.ts";
import type { Hello, Market } from "./types";

// the fee edge

/** The rates an order on a market is priced with, in bps of its notional. */
export interface TicketRates {
  makerBps: number;
  takerBps: number;
  /** this terminal's builder fee on a maker fill; 0 on the buying side of a spot pair, where builder codes do not apply */
  builderBps: number;
  /** a spot pair pays the spot rates of the tier */
  spot: boolean;
  /** a spot buy: the builder fee is left out, and the line says so */
  spotBuy: boolean;
  /** whose rates these are: the account's own tier once the core has read it, the base tier before */
  source: "account" | "base" | null;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The rates of the ticket's market and side: the market's own (the account's fee tier from
 * `hello.fees`, scaled by the core for the market's dex and growth mode; the spot rates for a spot
 * pair) with the builder fee of its kind, or the tier itself and the builder's standard or growth
 * rate while the market list has not come. Null when neither is known.
 */
export function ticketRates(
  market: Pick<Market, "taker_bps" | "maker_bps" | "builder_bps" | "growth_mode" | "kind"> | undefined | null,
  hello: Pick<Hello, "fees" | "builder"> | null | undefined,
  isBuy: boolean,
): TicketRates | null {
  const spot = market?.kind === "spot";
  const spotBuy = spot && isBuy;
  const tier = hello?.fees;
  const source = tier?.source === "account" || tier?.source === "base" ? tier.source : null;
  if (market && finite(market.taker_bps) && finite(market.maker_bps)) {
    return { makerBps: market.maker_bps, takerBps: market.taker_bps, builderBps: spotBuy || !finite(market.builder_bps) ? 0 : market.builder_bps, spot, spotBuy, source };
  }
  if (!tier) return null;
  const makerBps = spot ? tier.spot_maker_bps : tier.maker_bps;
  const takerBps = spot ? tier.spot_taker_bps : tier.taker_bps;
  if (!finite(makerBps) || !finite(takerBps)) return null;
  const builder = hello?.builder;
  const charged = builder && (builder.active || builder.simulated) ? (market?.growth_mode ? builder.fee_bps_growth : builder.fee_bps_standard) : 0;
  return { makerBps, takerBps, builderBps: spotBuy || !finite(charged) ? 0 : charged, spot, spotBuy, source };
}

/** A fill of the ticket's order against a taker fill of the same size. */
export interface FeeEdge {
  /** how the order fills: an algorithm's post-only order (the only one KERF's fee is charged on), the person's Smart Maker, a manual limit, a manual market order */
  method: Method;
  makerBps: number;
  /** KERF's fee on a fill of this order: the market's builder rate on an algorithm's post-only order, nothing on a manual one */
  builderBps: number;
  /** what a fill of this ticket pays: maker + builder for an algorithm, the maker rate for a manual limit, the taker rate for a market order */
  allInBps: number;
  takerBps: number;
  /** taker minus maker and builder, as shown (two decimals): above zero the maker fill is cheaper */
  edgeBps: number;
  /** the edge on `usd` of notional; null without a size */
  saveUsd: number | null;
  verdict: "cheaper" | "same" | "dearer";
  spotBuy: boolean;
}

/**
 * The fee edge of an order of `usd` at these rates, by the builder rule of the cost module: `method` is how the order
 * fills (the Smart Maker is `maker`, the TWAP, the ladder and the iceberg are `algo`; only `algo` orders carry KERF's fee).
 * Rounded first: an edge of -0.001 bps is no edge, not "-0.00".
 */
export function feeEdge(rates: Pick<TicketRates, "makerBps" | "takerBps" | "builderBps"> & { spotBuy?: boolean }, usd: number, method: Method = "algo"): FeeEdge {
  const builderBps = kerfBps(method, rates);
  const allInBps = feeBps(method, rates);
  const edgeBps = rounded(rates.takerBps - allInBps, 2);
  const sized = Number.isFinite(usd) && usd > 0;
  return {
    method,
    makerBps: rates.makerBps,
    builderBps,
    allInBps,
    takerBps: rates.takerBps,
    edgeBps,
    saveUsd: sized ? (edgeBps / 10_000) * usd : null,
    verdict: edgeBps > 0 ? "cheaper" : edgeBps < 0 ? "dearer" : "same",
    spotBuy: rates.spotBuy === true,
  };
}

/** Dollars of a fee: cents, and a third decimal under ten cents ($0.025 on a $100 order must not read $0.03 or $0.00). */
export function fmtFeeUsd(usd: number): string {
  const abs = Math.abs(usd);
  return fmtUsd(abs, abs > 0 && rounded(abs, 2) < 0.1 ? 3 : 2);
}

/** The fee line in its three parts, so the ticket can break it where it has to and colour the result. */
export interface FeeLine {
  /** "Maker 1.50 + builder 0.50 = 2.00 bps" */
  cost: string;
  /** "vs Taker 4.50 bps" */
  versus: string;
  /** "Save $0.25 (2.5 bps)", or the honest words when a maker fill is not cheaper */
  result: string;
  /** the result where the ticket has one narrow line for it: "Not cheaper: $0.02 more" */
  short: string;
  /** the whole line for a short panel, the result first so a cut line loses the rates: "Save $0.25 (2.5 bps) · 2.00 vs 4.50 bps" */
  compact: string;
  /** the rates alone, "2.00 vs 4.50 bps": the part of the short panel's line that is dropped whole when there is no room for it */
  rates: string;
  tone: "good" | "flat" | "warn";
}

export function feeLine(edge: FeeEdge): FeeLine {
  // a manual order: the exchange's fee alone, and the line says so in place of a saving
  if (edge.method === "taker") {
    const rates = `${fmtFixed(edge.takerBps, 2)} bps`;
    return { cost: `Taker ${rates}`, versus: "", result: MANUAL_NO_FEE, short: MANUAL_NO_FEE, compact: `${MANUAL_NO_FEE} · taker ${rates}`, rates, tone: "flat" };
  }
  if (edge.method === "limit") {
    const rates = `${fmtFixed(edge.allInBps, 2)} vs ${fmtFixed(edge.takerBps, 2)} bps`;
    return { cost: `Maker ${fmtFixed(edge.makerBps, 2)} bps`, versus: `vs Taker ${fmtFixed(edge.takerBps, 2)} bps`, result: MANUAL_NO_FEE, short: MANUAL_NO_FEE, compact: `${MANUAL_NO_FEE} · ${rates}`, rates, tone: "flat" };
  }
  const cost = edge.method === "maker"
    ? `Maker ${fmtFixed(edge.makerBps, 2)} bps, no KERF fee`
    : edge.spotBuy
    ? `Maker ${fmtFixed(edge.makerBps, 2)} bps, no builder fee`
    : `Maker ${fmtFixed(edge.makerBps, 2)} + builder ${fmtFixed(edge.builderBps, 2)} = ${fmtFixed(edge.allInBps, 2)} bps`;
  const versus = `vs Taker ${fmtFixed(edge.takerBps, 2)} bps`;
  const bps = `${fmtFixed(Math.abs(edge.edgeBps), 1)} bps`;
  const rates = `${fmtFixed(edge.allInBps, 2)} vs ${fmtFixed(edge.takerBps, 2)} bps`;
  if (edge.verdict === "same") return { cost, versus, result: "No fee edge: a maker fill costs the same", short: "No fee edge", compact: `No fee edge · ${rates}`, rates, tone: "flat" };
  if (edge.verdict === "dearer") {
    const more = edge.saveUsd == null ? `${bps} more` : `${fmtFeeUsd(edge.saveUsd)} more`;
    return { cost, versus, result: edge.saveUsd == null ? `Maker is not cheaper here: ${bps} more` : `Maker is not cheaper here: ${more} (${bps})`, short: `Not cheaper: ${more}`, compact: `Not cheaper: ${more} · ${rates}`, rates, tone: "warn" };
  }
  const save = edge.saveUsd == null ? `Save ${bps}` : `Save ${fmtFeeUsd(edge.saveUsd)} (${bps})`;
  return { cost, versus, result: save, short: save, compact: `${save} · ${rates}`, rates, tone: "good" };
}

/** The whole line as one sentence: "Maker 1.50 + builder 0.50 = 2.00 bps vs Taker 4.50 bps → save $0.25 (2.5 bps)". */
export function feeLineText(edge: FeeEdge): string {
  const line = feeLine(edge);
  return `${[line.cost, line.versus].filter(Boolean).join(" ")} → ${line.result}`;
}

/** The two fees of the ticket's order, each on a line of its own under the button (v1.3.1): whose it is, and how much. */
export interface OrderFees {
  exchange: string;
  exchangeTitle: string;
  kerf: string;
  kerfTitle: string;
  /** KERF takes nothing on this order: the line is green */
  free: boolean;
}

/** Dollars of a fee that is not nothing: a fraction of a tenth of a cent never reads as zero. `most`: rounded up, for words like "up to". */
function feeWords(usd: number, most: boolean): string {
  if (usd < 0.001) return most ? "$0.001" : "under $0.001";
  // "$0.05", not "$0.050": the same figure as in How KERF earns
  return fmtFeeUsd(most ? Math.ceil(usd * 1000 - 1e-6) / 1000 : usd).replace(/(\.\d\d)0$/, "$1");
}

/**
 * What Hyperliquid and what KERF take on an order of `usd` that fills as `method`, by the rule of the cost module at the account's own rates. Without a
 * size the lines say the rates. KERF's fee is charged on the post-only fills alone, so what an algorithm may pay is "up to" the whole size.
 */
export function orderFees(rates: Pick<TicketRates, "makerBps" | "takerBps" | "builderBps"> | null, usd: number | null, method: Method): OrderFees {
  const kerfRate = rates ? kerfBps(method, rates) : carriesKerfFee(method) ? null : 0;
  const rate = rates ? exchangeBps(method, rates) : null;
  const sized = usd !== null && Number.isFinite(usd) && usd > 0 ? usd : null;
  const bps = (value: number) => `${fmtFixed(value, 2).replace(/\.?0+$/, "")} bps`;
  const of = (value: number) => ((sized ?? 0) * value) / 10_000;
  const free = kerfRate === 0;
  return {
    exchange: rate === null ? "reading the rates" : rate === 0 ? "$0" : sized === null ? (rate < 0 ? `pays you ${bps(-rate)}` : bps(rate)) : rate < 0 ? `pays you ${feeWords(of(-rate), false)}` : feeWords(of(rate), false),
    exchangeTitle:
      rate === null
        ? "Hyperliquid's own fee. The account's rates are not read yet."
        : `Hyperliquid's own fee at your account's rate: ${bps(rate)} for ${method === "taker" ? "an order that takes from the book" : "an order that rests in the book"}.${method === "algo" ? " What is left at the end and is taken from the book pays the taker rate." : ""}`,
    kerf: free ? "$0" : kerfRate === null ? "reading the rates" : sized === null ? `up to ${bps(kerfRate)}` : `up to ${feeWords(of(kerfRate), true)}`,
    kerfTitle: free
      ? carriesKerfFee(method)
        ? "KERF takes nothing on this order: your tier, your referral code or this market has a KERF rate of 0."
        : "KERF takes nothing on an order you place yourself."
      : `KERF's fee${kerfRate === null ? "" : `, ${bps(kerfRate)}`}, on the post-only fills of a Passive TWAP alone: what is taken from the book, or is not filled, pays KERF nothing.`,
    free,
  };
}

// the margin

export interface TicketMargin {
  /** the margin the order takes, USD; null when it takes none or it is not known */
  usd: number | null;
  /** "$100.00 at 10x cross" */
  text: string;
  tone: "plain" | "dim" | "warn";
  title: string;
}

/**
 * The margin of the ticket's order. `plan`: the core's own figure when the form asked for the plan
 * (it counts the leverage typed there); otherwise the notional over the market's leverage. A spot
 * order is paid in full, and an order that only reduces a position takes no margin.
 */
export function ticketMargin(input: {
  usd: number;
  spot: boolean;
  reduceOnly: boolean;
  /** the market's leverage and margin mode, when the core has said them */
  leverage?: number | null;
  cross?: boolean | null;
  /** LIVE before the exchange has named the account's leverage on this market: no margin is counted at the default */
  unread?: boolean;
  plan?: { required_margin_usd: number | null; leverage: number | null; margin_ok: boolean | null; leverage_source?: string } | null;
}): TicketMargin {
  const sized = Number.isFinite(input.usd) && input.usd > 0;
  if (input.spot) return { usd: sized ? input.usd : null, text: sized ? `${fmtUsd(input.usd)} in full, no leverage` : "Spot: paid in full, no leverage", tone: "dim", title: "A spot order is paid in full from the spot wallet: there is no leverage and no margin" };
  if (input.reduceOnly) return { usd: null, text: "None: reduce-only", tone: "dim", title: "A reduce-only order only shrinks a position: it takes no new margin" };
  const mode = input.cross == null ? "" : input.cross ? " cross" : " isolated";
  if (input.unread || input.plan?.leverage_source === "unread") return { usd: null, text: "leverage unread", tone: "dim", title: "The desk is reading the account's leverage on this market from Hyperliquid: the margin is counted once it has it, never at a default" };
  if (input.plan && finite(input.plan.required_margin_usd)) {
    const short = input.plan.margin_ok === false;
    return {
      usd: input.plan.required_margin_usd,
      text: `${fmtUsd(input.plan.required_margin_usd)} at ${input.plan.leverage}x${mode}${short ? " · not free" : ""}`,
      tone: short ? "warn" : "plain",
      title: short ? "The account does not have this much margin free: the exchange would refuse the order" : "The margin this order takes, as KERF's plan counts it at the plan's leverage",
    };
  }
  const leverage = finite(input.leverage) && input.leverage > 0 ? input.leverage : null;
  if (!sized) return { usd: null, text: leverage ? `— at ${leverage}x${mode}` : "—", tone: "dim", title: "Enter a size: the margin is the notional over the market's leverage" };
  if (leverage == null) return { usd: null, text: "—", tone: "dim", title: "The desk reads the leverage of the selected market only: select this market to see the margin its order takes" };
  const usd = input.usd / leverage;
  return { usd, text: `${fmtUsd(usd)} at ${leverage}x${mode}`, tone: "plain", title: `The margin this order takes: ${fmtSizeUsd(input.usd)} of notional over ${leverage}x, the market's leverage now` };
}

// the risk

/** The stop the ticket's order carries, as the summary needs it. */
export type TicketStop =
  | { kind: "none" }
  /** a distance from the average entry, percent */
  | { kind: "pct"; pct: number }
  /** a stop price, measured from `entryPx` */
  | { kind: "px"; px: number }
  /** the core's plan measured the loss at the stop, fees and the slippage buffer included */
  | { kind: "plan"; lossUsd: number };

export interface TicketRisk {
  /** what the order loses if its stop fills, USD; null without a stop */
  usd: number | null;
  /** the same in percent of the account's equity; null when the equity is not known */
  pctEquity: number | null;
  text: string;
  /** the same in a few words, for a short panel whose line holds one row (absent: the text is short already) */
  short?: string;
  tone: "plain" | "dim" | "warn";
  title: string;
}

/** The words of an order with no stop at all: the same in the ticket and in its tests. */
export const NO_STOP_RISK = "No stop-loss: the whole position is at risk.";
/** ... and in a short panel, where the line is one row of 216 px */
export const NO_STOP_RISK_SHORT = "No stop-loss: whole size at risk.";

/** Where the stop would rest and what it would cost, for the line beside its field: `SL ≈ 44,590 · −$20.00`. Null while there is no stop,
 *  no price, or the stop is on the wrong side of it (the core refuses that one). */
export function stopAhead(input: { isBuy: boolean; stop: TicketStop; entryPx: number | null; usd: number; formatPx: (px: number) => string }): { px: number; lossUsd: number | null; text: string } | null {
  const { stop, entryPx, isBuy } = input;
  if (!finite(entryPx) || entryPx <= 0 || (stop.kind !== "pct" && stop.kind !== "px")) return null;
  const px = stop.kind === "px" ? stop.px : entryPx * (1 - ((isBuy ? 1 : -1) * stop.pct) / 100);
  if (!Number.isFinite(px) || px <= 0 || (isBuy ? px >= entryPx : px <= entryPx)) return null;
  const lossUsd = finite(input.usd) && input.usd > 0 ? (input.usd * Math.abs(entryPx - px)) / entryPx : null;
  return { px, lossUsd, text: `${stopWord().sl} ${stop.kind === "pct" ? "≈ " : ""}${input.formatPx(px)}${lossUsd == null ? "" : ` · −${fmtUsd(lossUsd)}`}` };
}

/**
 * What is at risk. With a stop: the loss if it fills, in dollars and, when the core says the
 * account's value, in percent of the equity. Without one the whole position is at risk, and the
 * summary says so in amber. `attached`: the stop will rest on Hyperliquid (false: a stop-loss price
 * that only sizes the order).
 */
export function ticketRisk(input: { usd: number; spot: boolean; reduceOnly: boolean; isBuy: boolean; stop: TicketStop; attached: boolean; entryPx?: number | null; equity?: number | null }): TicketRisk {
  if (input.reduceOnly && !input.spot) return { usd: null, pctEquity: null, text: "Reduce-only: it can only shrink a position.", tone: "dim", title: "A reduce-only order adds no risk: it can only make the position smaller" };
  if (input.spot) return { usd: null, pctEquity: null, text: "Spot: no stop, you risk the cost.", tone: "dim", title: "Hyperliquid has no stop orders that this desk attaches on spot: a spot buy can lose what it paid" };
  const sized = Number.isFinite(input.usd) && input.usd > 0;
  let loss: number | null = null;
  let estimate = false;
  if (input.stop.kind === "plan") loss = finite(input.stop.lossUsd) ? Math.abs(input.stop.lossUsd) : null;
  else if (input.stop.kind === "pct" && sized && input.stop.pct > 0) {
    loss = (input.usd * input.stop.pct) / 100;
    estimate = true;
  } else if (input.stop.kind === "px" && sized && input.stop.px > 0 && finite(input.entryPx) && input.entryPx > 0) {
    const away = input.isBuy ? input.entryPx - input.stop.px : input.stop.px - input.entryPx;
    // a stop on the wrong side of the price is refused by the core: no risk figure is made up for it
    if (away > 0) {
      loss = (input.usd * away) / input.entryPx;
      estimate = true;
    }
  }
  if (input.stop.kind === "none") return { usd: null, pctEquity: null, text: NO_STOP_RISK, short: NO_STOP_RISK_SHORT, tone: "warn", title: "This order carries no exchange stop: nothing on Hyperliquid limits its loss. Attach an exchange stop, or set a stop-loss price in the plan." };
  if (loss == null) return { usd: null, pctEquity: null, text: sized ? "Set a stop-loss to see the risk." : "—", tone: "dim", title: "The risk is the size times the distance to the stop" };
  const equity = finite(input.equity) && input.equity > 0 ? input.equity : null;
  const pctEquity = equity != null ? (loss / equity) * 100 : null;
  const share = pctEquity != null ? ` · ${pctEquity < 0.01 ? "<0.01" : fmtFixed(pctEquity, 2)}% of equity` : "";
  if (!input.attached) {
    return { usd: loss, pctEquity, text: `${fmtUsd(loss)}${share} · stop not attached`, tone: "warn", title: "The stop-loss price only sizes the order: nothing rests on Hyperliquid until the stop is attached, so the loss is not limited to this." };
  }
  return {
    usd: loss,
    pctEquity,
    text: `${estimate ? "~" : ""}${fmtUsd(loss)}${share}`,
    tone: "plain",
    title: estimate
      ? "The loss if the exchange stop fills at its trigger: the price move on this size, before fees and slippage"
      : "The loss if the stop-loss fills, as KERF's plan counts it: the price move, the entry and exit fees and the slippage buffer of the stop's market exit",
  };
}

// the size and the action

/** "0.01648 BTC · $1,000"; "—" without a size. */
export function ticketSizeText(size: number, szDecimals: number, token: string, usd: number): string {
  if (!(size > 0)) return usd > 0 ? `~ ${fmtSizeUsd(usd)}` : "—";
  return `${fmtFixed(size, szDecimals)} ${token}${usd > 0 ? ` · ${fmtSizeUsd(usd)}` : ""}`;
}

/** The two lines of the action button: what it sends ("Buy 0.01648 BTC · $1,000") and how ("Smart Maker"). */
export function actionLabel(input: { isBuy: boolean; size: number; szDecimals: number; token: string; usd: number; engine: string }): { order: string; engine: string; text: string } {
  const side = input.isBuy ? "Buy" : "Sell";
  const order = input.size > 0 ? `${side} ${fmtFixed(input.size, input.szDecimals)} ${input.token}${input.usd > 0 ? ` · ${fmtSizeUsd(input.usd)}` : ""}` : `${side} ${input.token}`;
  return { order, engine: input.engine, text: `${order} · ${input.engine}` };
}

// signed money

/**
 * Dollars with their sign, for a figure that can be either: "+$1.23", "-$0.004", "$0.00" for exactly nothing. Cents from ten cents up, a third decimal
 * under it (as the fees of the ticket are written) and a fourth when even that would round to nothing: a loss of a third of a cent reads "-$0.003", never
 * "+$0.00" or "-$0.00". Under a hundredth of a cent it is "$0.00" without a sign.
 */
export function fmtMoneySigned(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  for (const digits of [abs >= 0.1 ? 2 : 3, 4]) {
    if (Number(abs.toFixed(digits)) > 0) return `${value < 0 ? "-" : "+"}$${fmtFixed(abs, digits)}`;
  }
  return "$0.00";
}

/** Basis points with their sign and one decimal: "+9.3 bps", "-2.0 bps", "0.0 bps" (never "-0.0 bps"). */
export function fmtBpsSigned(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const r = rounded(value, 1);
  return `${r > 0 ? "+" : r < 0 ? "-" : ""}${fmtFixed(Math.abs(r), 1)} bps`;
}

/** What a task saved against a market taker, split in the two figures that mean different things (see `SavingsSplit`). */
export interface SavingsFigures {
  /** the maker fee against the taker fee on what filled, net of the builder fee: a rate, the guaranteed part */
  feeUsd: number;
  /** the fill price against the taker benchmark at arrival: the market's drift while the order waited, either sign */
  priceUsd: number;
  /** their sum */
  netUsd: number;
  netBps: number;
  /** what filled, USD */
  filledUsd: number;
}

/** A price difference under a cent, or under two bps of what filled, is noise: it is shown in the neutral tone, not as a win or a loss. */
export function priceTone(figures: Pick<SavingsFigures, "priceUsd" | "filledUsd">): "neutral" | "good" | "bad" {
  const bps = figures.filledUsd > 0 ? (figures.priceUsd / figures.filledUsd) * 10_000 : 0;
  if (Math.abs(figures.priceUsd) < 0.01 || Math.abs(bps) < 2) return "neutral";
  return figures.priceUsd > 0 ? "good" : "bad";
}
