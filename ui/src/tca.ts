// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Execution Leak Audit (TCA) in the ANALYTICS tab: what the core's answer (`GET /api/analytics/tca`)
// becomes on screen - the one sentence that names the main leak, four cards with their rows, the bars
// that compare the costs on one scale, and the plain words that explain each number. No DOM and no React
// in here, so it is tested on its own (tests/tca.test.mjs).
//
// Sign convention of the answer: every cost (`fees.paid_*`, `adverse.*`, `slippage.*`,
// `funding.cost_bps`) is positive when money was lost and negative when it was gained; `funding.net_usd`
// is a cash flow (negative = paid); `*_saved_usd` is positive when money was saved. On screen every
// number is read as profit and loss, like the rest of the tab: a minus in red is money lost, a plus in
// green is money gained. Only the one sentence names a leak by its size, so there it has no sign.

// with its extension, so node --test loads this module as it is
import { rangeTitle, toneOf, type Tone } from "./analytics.ts";
import { fmtFixed, fmtSavings, fmtSignedUsd, fmtUsd, rounded } from "./format.ts";
import { JOURNAL_RANGES, dayStart } from "./journal.ts";
import type { JournalRange } from "./types";

/** The costs the audit can name as the main leak. */
export type LeakKey = "fees" | "adverse" | "funding" | "slippage" | "stop_overrun";

export interface TcaFees {
  paid_usd: number | null;
  paid_bps: number | null;
  maker_volume_usd: number | null;
  taker_volume_usd: number | null;
  maker_pct: number | null;
  /** every maker fill of the range at the taker rate, minus what it paid the exchange; for the session the core's own running figure, the Fee savings row of Desk Health */
  maker_saved_usd: number | null;
  /** maker fills left out of `maker_saved_usd` because the desk could not price them */
  maker_unpriced_fills: number;
  vip_saved_usd: number | null;
  builder_paid_usd: number | null;
  taker_only_usd: number | null;
}

export interface TcaAdverse {
  maker_fills: number;
  measured_5s: number;
  measured_30s: number;
  cost_5s_usd: number | null;
  cost_5s_bps: number | null;
  cost_30s_usd: number | null;
  cost_30s_bps: number | null;
}

export interface TcaFunding {
  net_usd: number | null;
  paid_usd: number | null;
  received_usd: number | null;
  cost_bps: number | null;
}

export interface TcaSlippage {
  taker_fills: number;
  slippage_usd: number | null;
  slippage_bps: number | null;
  stops: number;
  stop_overrun_usd: number | null;
  stop_overrun_bps: number | null;
}

export interface TcaLeak {
  /** a `LeakKey`, "none", or a key a newer core adds */
  key: string;
  usd: number | null;
  bps: number | null;
}

export interface TcaView {
  range: JournalRange;
  from_ms: number;
  to_ms: number;
  fills: number;
  volume_usd: number | null;
  fees: TcaFees;
  adverse: TcaAdverse;
  funding: TcaFunding;
  slippage: TcaSlippage;
  main_leak: TcaLeak;
}

export function tcaUrl(range: JournalRange, startH?: number): string {
  return `/api/analytics/tca?range=${range}${dayStart(range, startH)}`;
}

// reading the answer

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function whole(value: unknown): number {
  const n = num(value);
  return n === null || n < 0 ? 0 : Math.floor(n);
}

function block(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * The core's answer as the page uses it. A number the core could not give (null, missing, not a real
 * number) is `null` and shows as a dash, never as a zero; a block that is missing is all dashes. `null`
 * for an answer that is not an object at all.
 */
export function readTca(raw: unknown): TcaView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const fees = block(a.fees);
  const adverse = block(a.adverse);
  const funding = block(a.funding);
  const slippage = block(a.slippage);
  const leak = block(a.main_leak);
  const range = (JOURNAL_RANGES as string[]).includes(String(a.range)) ? (a.range as JournalRange) : "session";
  return {
    range,
    from_ms: num(a.from_ms) ?? 0,
    to_ms: num(a.to_ms) ?? 0,
    fills: whole(a.fills),
    volume_usd: num(a.volume_usd),
    fees: {
      paid_usd: num(fees.paid_usd),
      paid_bps: num(fees.paid_bps),
      maker_volume_usd: num(fees.maker_volume_usd),
      taker_volume_usd: num(fees.taker_volume_usd),
      maker_pct: num(fees.maker_pct),
      maker_saved_usd: num(fees.maker_saved_usd),
      maker_unpriced_fills: whole(fees.maker_unpriced_fills),
      vip_saved_usd: num(fees.vip_saved_usd),
      builder_paid_usd: num(fees.builder_paid_usd),
      taker_only_usd: num(fees.taker_only_usd),
    },
    adverse: {
      maker_fills: whole(adverse.maker_fills),
      measured_5s: whole(adverse.measured_5s),
      measured_30s: whole(adverse.measured_30s),
      cost_5s_usd: num(adverse.cost_5s_usd),
      cost_5s_bps: num(adverse.cost_5s_bps),
      cost_30s_usd: num(adverse.cost_30s_usd),
      cost_30s_bps: num(adverse.cost_30s_bps),
    },
    funding: { net_usd: num(funding.net_usd), paid_usd: num(funding.paid_usd), received_usd: num(funding.received_usd), cost_bps: num(funding.cost_bps) },
    slippage: {
      taker_fills: whole(slippage.taker_fills),
      slippage_usd: num(slippage.slippage_usd),
      slippage_bps: num(slippage.slippage_bps),
      stops: whole(slippage.stops),
      stop_overrun_usd: num(slippage.stop_overrun_usd),
      stop_overrun_bps: num(slippage.stop_overrun_bps),
    },
    main_leak: { key: typeof leak.key === "string" ? leak.key : "none", usd: num(leak.usd), bps: num(leak.bps) },
  };
}

// the range

const RANGE_PHRASE: Record<JournalRange, string> = { session: "this session", today: "today", "7d": "in the last 7 days", "30d": "in the last 30 days", all: "over all recorded fills" };

/** "this session", "in the last 7 days": how a sentence says which range it is about. */
export function rangePhrase(range: JournalRange): string {
  return RANGE_PHRASE[range] ?? RANGE_PHRASE.session;
}

// numbers on screen

/** Cents from ten cents up, four decimals below that (a session's first costs are fractions of a cent), whole dollars from $10,000. */
function digitsOf(value: number): number {
  const abs = Math.abs(value);
  return abs > 0 && abs < 0.1 ? 4 : abs >= 10_000 ? 0 : 2;
}

/** Dollars without a sign ("$58.20"); "—" for no number. */
export function plainDollars(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : fmtUsd(value, digitsOf(value));
}

/** A cost or a saving as profit and loss: a cost of 9.4 is "-$9.40", a cost of -1.2 (a gain) is "+$1.20". "—" for a number the core could not give. */
export function costMoney(cost: number | null | undefined): string {
  return signedMoney(impactOf(cost));
}

/** The same in basis points, two decimals; zero has no sign. */
export function costBps(cost: number | null | undefined): string {
  const impact = impactOf(cost);
  if (impact === null) return "—";
  const r = rounded(impact, 2);
  return `${r > 0 ? "+" : r < 0 ? "-" : ""}${fmtFixed(Math.abs(r), 2)} bps`;
}

/** A saving, or a cash flow, as signed dollars: a plus for money saved or received, a minus for money paid out. */
export function signedMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const digits = digitsOf(value);
  // zero has no sign: it is neither a gain nor a loss
  return rounded(value, digits) === 0 ? fmtUsd(0, 2) : fmtSignedUsd(value, digits);
}

/**
 * THE one formatter of the fee savings: the Fee savings row of Desk Health and the card's SAVED BY MAKER FILLS
 * both print through it, so a figure is rounded to the cent (or to four decimals under a cent) in exactly one
 * place. "—" for a figure the core could not work out; zero reads "+$0.00".
 */
export function feeSavingsText(value: number | null | undefined): string {
  return fmtSavings(value);
}

const SCOPE_TAG: Record<JournalRange, string> = { session: "session", today: "today", "7d": "7 days", "30d": "30 days", all: "all time" };

/** The period a figure is about, in a word or two for the tag beside its label. */
export function scopeTag(range: JournalRange): string {
  return SCOPE_TAG[range] ?? SCOPE_TAG.session;
}

/** A cost seen as profit and loss: the sign turned over (a cost is money out). `null` stays `null`. */
export function impactOf(cost: number | null | undefined): number | null {
  if (cost == null || !Number.isFinite(cost)) return null;
  return cost === 0 ? 0 : -cost;
}

/** Red for a loss, green for a gain, quiet for zero, plain for no number: the colour of a cost. */
export function costTone(cost: number | null | undefined): Tone {
  return toneOf(impactOf(cost));
}

/** The size of a leak, without a sign ("$9.40"), for the sentence. */
export function leakMoney(usd: number): string {
  return plainDollars(Math.abs(usd));
}

/** "1.04 bps" */
export function leakBps(bps: number): string {
  return `${fmtFixed(Math.abs(bps), 2)} bps`;
}

/** A share of the volume: "72.0%". */
export function pctText(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : `${fmtFixed(value, 1)}%`;
}

/** "26 of 30 fills" */
export function measuredText(measured: number, total: number): string {
  return `${measured.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} fill${total === 1 ? "" : "s"}`;
}

// the sentence

/** A plain phrase for each key, as it reads in "Main leak this session: <phrase>, $9.40 (1.04 bps)". */
export const LEAK_PHRASE: Record<LeakKey, string> = {
  fees: "trading fees",
  adverse: "adverse selection after maker fills",
  funding: "funding payments",
  slippage: "slippage on taker fills",
  stop_overrun: "stops filling beyond their trigger",
};

/** One line of plain advice for the block that is the main leak. A pointer, never a promise. */
export const LEAK_ADVICE: Record<LeakKey, string> = {
  fees: "Most of the cost is fees: more of the volume as maker (Smart Maker) pays the lower rate.",
  adverse: "The price moved against resting orders after they filled: consider the Anti-Snipe Shield or a wider offset.",
  funding: "Funding is the price of holding: a smaller size or a shorter hold pays less of it.",
  slippage: "Taker orders paid the spread and more: Smart Maker or smaller slices may pay less.",
  stop_overrun: "Stops filled beyond their trigger: a stop-limit with some distance can cap that, but may miss the exit.",
};

export function isLeakKey(key: string): key is LeakKey {
  return Object.prototype.hasOwnProperty.call(LEAK_PHRASE, key);
}

export type Verdict =
  | { kind: "none-yet"; text: string }
  | { kind: "clean"; text: string }
  | { kind: "leak"; key: string; lead: string; phrase: string; amount: string | null; text: string };

/**
 * The sentence on top, in pieces (the page colours the amount) and as one text. "Not enough fills yet"
 * when the range has no fill; "No measurable leak this session" when the core names none; otherwise
 * "Main leak this session: adverse selection after maker fills, $9.40 (1.04 bps)". A key the page does
 * not know yet still gets a sentence, with a generic phrase.
 */
export function verdictOf(view: TcaView | null | undefined): Verdict {
  if (!view || view.fills === 0) return { kind: "none-yet", text: "Not enough fills yet" };
  const key = view.main_leak.key;
  if (key === "none") return { kind: "clean", text: `No measurable leak ${rangePhrase(view.range)}` };
  const lead = `Main leak ${rangePhrase(view.range)}: `;
  const phrase = isLeakKey(key) ? LEAK_PHRASE[key] : "an execution cost";
  const { usd, bps } = view.main_leak;
  const amount = usd === null ? null : bps === null ? leakMoney(usd) : `${leakMoney(usd)} (${leakBps(bps)})`;
  return { kind: "leak", key, lead, phrase, amount, text: `${lead}${phrase}${amount ? `, ${amount}` : ""}` };
}

export function leakSentence(view: TcaView | null | undefined): string {
  return verdictOf(view).text;
}

// bars

/** The biggest size among some costs (a gain counts by its size): the length of a full bar. 0 when there is none. */
export function barScale(costs: (number | null | undefined)[]): number {
  let top = 0;
  for (const cost of costs) if (cost != null && Number.isFinite(cost)) top = Math.max(top, Math.abs(cost));
  return top;
}

/** Part of a full bar, 0 to 1: a cost against the scale. A cost that is not zero keeps a sliver, so it can still be seen. */
export function barFraction(cost: number | null | undefined, scale: number): number {
  if (cost == null || !Number.isFinite(cost) || !(scale > 0) || cost === 0) return 0;
  return Math.min(1, Math.max(0.02, Math.abs(cost) / scale));
}

// the cards

export interface TcaRow {
  id: string;
  label: string;
  /** what is shown: dollars or a count or a share; "—" when the core did not record it */
  value: string;
  tone: Tone;
  /** the cost in basis points, for a row with a bar */
  bps: string | null;
  /** the bar of a cost row: part of the shared scale and the colour of what it is */
  bar: { fraction: number; tone: Tone } | null;
  /** the core could not give this number */
  missing: boolean;
  /** one line on what the number is, for the tooltip */
  hint: string;
  /** the period the number is about, when the row is one the header also shows (SAVED BY MAKER FILLS): "session", "7 days"... */
  scope?: string;
}

export interface TcaCard {
  key: "fees" | "adverse" | "funding" | "slippage";
  title: string;
  /** what this block asks, for the tooltip of its title */
  question: string;
  /** the same in a few words, always on screen under the title: the jargon of the title in plain words */
  gist: string;
  /** this block holds the main leak */
  main: boolean;
  rows: TcaRow[];
  /** a line in small type under the rows, or null, and the longer words of its tooltip */
  caption: string | null;
  captionHint: string | null;
  /** the advice, only when this block holds the main leak */
  advice: string | null;
}

/** A hint that says the number is missing instead of repeating what it would be. */
const NOT_RECORDED = "Not recorded: the journal does not have this number for the range.";

function costRow(id: string, label: string, usd: number | null, bps: number | null, scale: number, hint: string): TcaRow {
  const missing = usd === null;
  return {
    id,
    label,
    value: costMoney(usd),
    tone: costTone(usd),
    bps: costBps(bps),
    bar: missing ? null : { fraction: barFraction(usd, scale), tone: costTone(usd) },
    missing,
    hint: missing ? `${hint}\n${NOT_RECORDED}` : hint,
  };
}

function infoRow(id: string, label: string, value: string, tone: Tone, missing: boolean, hint: string): TcaRow {
  return { id, label, value, tone, bps: null, bar: null, missing, hint: missing ? `${hint}\n${NOT_RECORDED}` : hint };
}

/**
 * SAVED BY MAKER FILLS. The same figure, printed the same way, as the Fee savings row of Desk Health when the range is this
 * session; any other range is labelled with its period, because it adds up the journal's maker fills of that period
 * (at the taker rates of today) and is not the header's number.
 */
function makerSavedRow(view: TcaView): TcaRow {
  const { fees, range } = view;
  const value = fees.maker_saved_usd;
  const rule = "What every maker fill would have cost at the exchange's taker rate on its market, minus all it paid, KERF's fee included, whatever order made it (Smart Maker, 1-click limit, Ladder, Iceberg, breakout entry, TWAP slice, pair leg, router, a resting limit). A taker order carries no KERF fee.";
  const where = range === "session" ? "This session: the same number as Fee savings in Desk Health." : `The journal's maker fills ${rangePhrase(range)}, not the session: Fee savings in Desk Health counts this session only.`;
  const row = infoRow("maker_saved", "Saved by maker fills", feeSavingsText(value), toneOf(value), value === null, `${rule}\n${where}`);
  row.scope = scopeTag(range);
  return row;
}

/** The costs of a view that go on the shared scale of the bars, in the order of the cards. */
export function scaleCosts(view: TcaView): (number | null)[] {
  return [view.fees.paid_usd, view.adverse.cost_30s_usd, view.funding.net_usd === null ? null : -view.funding.net_usd, view.slippage.slippage_usd, view.slippage.stop_overrun_usd];
}

/** The fee tiers the core reports (feeTier.ts), by the name a person reads. */
export type TcaTier = "standard" | "pro" | "desk";

const TIER_NAME: Record<TcaTier, string> = { standard: "Standard", pro: "Pro VIP", desk: "Desk VIP" };

/** The four cards of the audit; `tier` is the account's fee tier when the page knows it. */
export function tcaCards(view: TcaView, tier: TcaTier | null = null): TcaCard[] {
  const { fees, adverse, funding, slippage } = view;
  const scale = barScale(scaleCosts(view));
  const leak = view.main_leak.key;
  const advice = (key: LeakKey): string | null => (leak === key ? LEAK_ADVICE[key] : null);
  const fundingCost = funding.net_usd === null ? null : -funding.net_usd;

  const tierName = tier ? TIER_NAME[tier] : null;
  const takerOnly = fees.taker_only_usd === null ? null : plainDollars(fees.taker_only_usd);
  const unpriced = fees.maker_unpriced_fills;
  const unpricedText = unpriced > 0 ? `${unpriced.toLocaleString("en-US")} maker fill${unpriced === 1 ? "" : "s"} not priced` : null;
  const feeCaption = tierName || takerOnly || unpricedText ? [tierName && `${tierName} tier`, takerOnly && `all taker ${takerOnly}`, unpricedText].filter(Boolean).join(" · ") : null;
  const feeCaptionHint = [tierName && `The account is on the ${tierName} tier.`, takerOnly && `The same volume as all taker fills at the Standard tier would have paid ${takerOnly}.`, unpricedText && `${unpricedText}: the desk does not know their market or the exchange gave no fee, so they are not in Saved by maker fills.`].filter(Boolean).join(" ") || null;
  return [
    {
      key: "fees",
      title: "Maker vs taker fees",
      question: "What the fees cost, and what the maker fills and KERF's lower fee saved.",
      gist: "What fees cost and what you saved",
      main: leak === "fees",
      rows: [
        costRow("fees_paid", "Fees paid", fees.paid_usd, fees.paid_bps, scale, `Exchange fees plus KERF's builder fee of every fill in the range${fees.builder_paid_usd === null ? "" : ` (the builder fee is ${plainDollars(fees.builder_paid_usd)} of it)`}.`),
        infoRow(
          "maker_share",
          "Maker share",
          pctText(fees.maker_pct),
          "none",
          fees.maker_pct === null,
          `Share of the traded volume that was filled as a maker${fees.maker_volume_usd === null || fees.taker_volume_usd === null ? "" : `: ${plainDollars(fees.maker_volume_usd)} maker, ${plainDollars(fees.taker_volume_usd)} taker`}.`,
        ),
        makerSavedRow(view),
        infoRow(
          "vip_saved",
          "KERF fee saved",
          signedMoney(fees.vip_saved_usd),
          toneOf(fees.vip_saved_usd),
          fees.vip_saved_usd === null,
          "KERF's fee at the Standard tier, minus the fee that was charged: the discount of your VIP tier, on the fills whose order carries KERF's code.",
        ),
      ],
      caption: feeCaption,
      captionHint: feeCaptionHint,
      advice: advice("fees"),
    },
    {
      key: "adverse",
      title: "Adverse selection",
      question: "How far the price moved against your maker fills just after they filled (the sniper cost).",
      gist: "Sniper cost: price moves after a fill",
      main: leak === "adverse",
      rows: [
        costRow("adverse_30s", "After 30 sec", adverse.cost_30s_usd, adverse.cost_30s_bps, scale, "The mid price 30 seconds after each maker fill, against the fill price, times the size. The main leak counts this one."),
        infoRow("adverse_5s", "After 5 sec", adverse.cost_5s_usd === null ? "—" : `${costMoney(adverse.cost_5s_usd)} · ${costBps(adverse.cost_5s_bps)}`, costTone(adverse.cost_5s_usd), adverse.cost_5s_usd === null, "The same after 5 seconds."),
        infoRow("adverse_measured", "Measured", adverse.maker_fills === 0 ? "—" : `${measuredText(adverse.measured_30s, adverse.maker_fills)}`, "none", adverse.maker_fills === 0, `Maker fills whose price 30 s later is known, of all maker fills. After 5 s: ${measuredText(adverse.measured_5s, adverse.maker_fills)}.`),
      ],
      caption: null,
      captionHint: null,
      advice: advice("adverse"),
    },
    {
      key: "funding",
      title: "Funding impact",
      question: "What holding positions paid and received in funding.",
      gist: "What holding positions paid or earned",
      main: leak === "funding",
      rows: [
        costRow("funding_net", "Net funding", fundingCost, funding.cost_bps, scale, "Funding received minus funding paid in the range, as profit and loss."),
        infoRow("funding_paid", "Paid", signedMoney(funding.paid_usd === null ? null : -Math.abs(funding.paid_usd)), toneOf(funding.paid_usd === null ? null : -Math.abs(funding.paid_usd)), funding.paid_usd === null, "Funding payments paid out."),
        infoRow("funding_received", "Received", signedMoney(funding.received_usd === null ? null : Math.abs(funding.received_usd)), toneOf(funding.received_usd), funding.received_usd === null, "Funding payments received."),
      ],
      caption: null,
      captionHint: null,
      advice: advice("funding"),
    },
    {
      key: "slippage",
      title: "Slippage & stop overrun",
      question: "What taker fills paid beyond the mid, and how far stops filled beyond their trigger.",
      gist: "Cost of taker fills and stop fills",
      main: leak === "slippage" || leak === "stop_overrun",
      rows: [
        costRow("slippage", "Taker slippage", slippage.slippage_usd, slippage.slippage_bps, scale, `The fill price of ${slippage.taker_fills.toLocaleString("en-US")} taker fill${slippage.taker_fills === 1 ? "" : "s"} against the mid when the order was sent, times the size.`),
        costRow("stop_overrun", "Stop overrun", slippage.stop_overrun_usd, slippage.stop_overrun_bps, scale, `How far ${slippage.stops.toLocaleString("en-US")} stop${slippage.stops === 1 ? "" : "s"} filled beyond their trigger price, times the size.`),
      ],
      caption: `${slippage.taker_fills.toLocaleString("en-US")} taker fill${slippage.taker_fills === 1 ? "" : "s"} · ${slippage.stops.toLocaleString("en-US")} stop${slippage.stops === 1 ? "" : "s"}`,
      captionHint: "Taker fills measured against the mid, and stops measured against their trigger.",
      advice: advice(leak === "stop_overrun" ? "stop_overrun" : "slippage"),
    },
  ];
}

// how the numbers are made

export interface TcaNote {
  title: string;
  text: string;
}

/** How each number is computed, for the details under the cards. */
export const TCA_NOTES: TcaNote[] = [
  { title: "Reading the colours", text: "Every number is profit and loss: a minus in red is money lost, a plus in green is money gained. The bars share one scale, so the longest bar is the biggest cost." },
  { title: "Fees", text: "Fees paid add the exchange fee of every fill and KERF's fee where a fill carries one: the resting parts of Passive TWAP and a bot's Smart Maker (your own Smart Maker, Scaled Ladder, Iceberg, pairs, a manual order, a taker order and a stop pay no KERF fee). Saved by maker fills is what every maker fill (whatever order made it) would have cost at the exchange's taker rate, minus all it paid, KERF's fee included. For this session it is the very figure of Fee savings in Desk Health; any other period is labelled with its own. KERF fee saved is KERF's fee at the Standard tier minus the fee charged, on the fills that carry it: the discount of a VIP tier." },
  { title: "Adverse selection", text: "After a maker fill the mid price is read again 5 and 30 seconds later. If it moved against the fill (you bought and the price fell), that move times the size is the cost. Only fills whose later price is known are counted; the basis points are over their volume." },
  { title: "Funding", text: "Funding received minus funding paid in the range, in dollars and in basis points of the traded volume." },
  { title: "Slippage", text: "For a taker fill: its price against the mid at the moment the order was sent, times the size. Positive when it paid more than the mid." },
  { title: "Stop overrun", text: "For a stop that fired: how far its fill landed beyond the trigger price, times the size." },
  { title: "Main leak", text: "The biggest cost of the range among fees, adverse selection after 30 s, funding, slippage and stop overrun. A cost that is zero or a gain is never a leak." },
];

/** The title of the section, and the one line under it that says what it is. */
export const TCA_TITLE = "Execution Leak Audit (TCA)";
export const TCA_HINT = "Where this range's execution money went: fees, adverse selection, funding, slippage and stop overrun. Read from your own fills; nothing is sent anywhere.";

/** The range as the section's caption says it. */
export function captionOf(view: TcaView | null | undefined, range: JournalRange): string {
  const title = rangeTitle(range);
  if (!view) return title;
  return `${title} · ${view.fills.toLocaleString("en-US")} fill${view.fills === 1 ? "" : "s"}${view.volume_usd === null ? "" : ` · ${plainDollars(view.volume_usd)} traded`}`;
}
