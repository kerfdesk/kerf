// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Cost page of REVIEW (v1.3), as plain data: what the core's answers (the Leak Audit `GET /api/analytics/leaks`, the journal
// `GET /api/journal`, the session's scorecard of the state, the queue model's fit `GET /api/queue/fit`) become on the page's tiles, its lines,
// its table by market and its bars by hour. No page and no store in here, so it is tested on its own (tests/v130-review-cost.test.mjs).
//
// The Cost page never asks the Execution audit (`/api/analytics/tca`) for a range: every figure it shows is of the Leak Audit's range
// (today, 7d, 30d: words the core and the sandbox both answer) or of the session. A figure the desk cannot give is a dash, never a zero.

import {
  LEAK_LINES,
  leakBps,
  leakMoney,
  leakViews,
  type LeakId,
  type LeakLine,
  type LeakRow,
  type Leaks,
} from "./leaks.ts";
import { FIT_HORIZONS, type QueueFit } from "./queueFit.ts";
import { signedMoney } from "./tca.ts";
import type { JournalRow, Scorecard } from "./types.ts";

/** The meaning of a colour (the kit's `Ink`): the page picks the class of it. */
export type CostInk = "lime" | "sky" | "red" | "amber" | "dim" | "fg";

/** What a figure says when share mode hides amounts. */
export const HIDDEN = "•••";

const compact = (usd: number): string => {
  const abs = Math.abs(usd);
  if (abs >= 1e6) return `$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 999.5) return `$${(abs / 1e3).toFixed(abs >= 1e5 ? 0 : 1)}K`;
  return `$${abs.toFixed(0)}`;
};

/** A dollar figure as the page writes it, or the mask. */
export const money = (
  usd: number | null | undefined,
  hidden: boolean,
): string => (hidden ? HIDDEN : leakMoney(usd));
export const volumeText = (
  usd: number | null | undefined,
  hidden: boolean,
): string =>
  hidden ? HIDDEN : usd == null || !Number.isFinite(usd) ? "—" : compact(usd);

// ---- the tiles ----

export interface CostTile {
  id: string;
  label: string;
  value: string;
  note: string;
  ink: CostInk;
  title: string;
}

/**
 * The four figures of the top of the page. `saved` and `maker` come from the journal's total of the same range (what the fills saved against
 * taking the same size as a taker; the share of the volume filled as a maker); the rest from the audit.
 */
export function costTiles(
  leaks: Leaks,
  journal: JournalRow | null,
  hidden: boolean,
): CostTile[] {
  const total = leaks.total;
  const empty = total.fills === 0;
  const cost = total.total_usd;
  const gain = !empty && cost < -0.0005;
  const volume = total.volume_usd;
  const known = journal != null && journal.trades > 0;
  const saved = known ? journal.saved_vs_taker_usd : null;
  const makerPct = known && Number.isFinite(journal.maker_pct) ? journal.maker_pct : null;
  // "Saved -$0.06" is a riddle: what cost more says so (the same word in Results and the Journal)
  const more = saved != null && saved < -0.0005;
  const allTaker = saved != null ? cost + saved : null;
  const ofVolume = hidden || !(volume > 0) ? "the volume" : compact(volume);
  return [
    {
      id: "cost",
      label: gain ? "Trading earned you" : "Trading cost you",
      value: empty ? "—" : money(Math.abs(cost), hidden),
      note: empty
        ? "no fill in this range"
        : `${leakBps(Math.abs(cost), volume)} bps of ${ofVolume}`,
      ink: gain ? "lime" : "fg",
      title: "What you paid to trade: fees, the spread, slippage and funding, the lines of the table under it added up. Your result in Results already counts it; the rest of a result is the price's own move",
    },
    {
      id: "saved",
      label: more ? "Limit orders cost" : "Saved by limit orders",
      value: saved == null ? "—" : hidden ? HIDDEN : more ? leakMoney(-saved) : signedMoney(saved),
      note: more ? "more than market" : "against sending all at market",
      ink: saved != null && saved > 0 ? "lime" : "fg",
      title: `What the finished Smart Maker, pair and TWAP orders saved against sending the same size at market when they started: the better price and the lower fee, KERF's fee counted${
        allTaker != null && allTaker > 0 && !hidden
          ? `. All as a taker: ${leakMoney(allTaker)}, ${leakBps(allTaker, volume)} bps`
          : ""
      }`,
    },
    {
      id: "maker",
      label: "Filled by limit orders",
      value: makerPct == null ? "—" : `${Math.round(makerPct)}%`,
      note:
        makerPct == null || !(volume > 0)
          ? "—"
          : hidden
            ? "of the volume"
            : `${compact((volume * makerPct) / 100)} of ${compact(volume)}`,
      ink: "fg",
      title: "The maker share: the part of the volume that was filled as a maker, which pays the lower fee",
    },
    {
      id: "kerf",
      label: "KERF fee",
      value: empty ? "—" : money(total.kerf_fee_usd, hidden),
      note: "only on orders KERF works for you",
      ink: "fg",
      title:
        "KERF's builder fee: charged on the fills of KERF's post-only algorithm orders (Passive TWAP, and orders a bot hands to KERF)",
    },
  ];
}

// ---- where the cost went ----

export interface CostPart {
  id: string;
  label: string;
  /** a cost in dollars (a plus is money lost); null when nothing measured it */
  usd: number | null;
  money: string;
  bps: string;
  /** 0..1 against the largest part */
  width: number;
  /** the largest cost of the range */
  main: boolean;
  gain: boolean;
  /** no payment, and in no sum: it stands under the line of the table */
  apart: boolean;
  how: string;
  title: string;
}

/** What each part is, for a person who has not read a book on it; the exact measure is the line's tooltip. */
const HOW: Record<string, string> = {
  fees: "the exchange's own fee on your fills",
  spread: "half the gap between buy and sell when you sent it",
  slippage: "filled worse than the price you saw",
  markout: "not a payment, a hint: 30 s after your limit orders filled the price had moved against you, so they filled early",
  funding: "paid less received while holding",
  kerf: "only Passive TWAP and orders a bot hands to KERF",
  stop_overrun: "a stop filled past the price you set",
  priority: "paid to be first",
};

/** The same part when it came out as a gain: "-$7.98, filled worse than the price you saw" said the opposite of its figure. */
const HOW_GAIN: Record<string, string> = {
  spread: "your limit orders earned the gap between buy and sell",
  slippage: "filled better than the price you saw",
  markout: "not a payment, a hint: 30 s after your limit orders filled the price had moved your way",
  funding: "received more than paid while holding",
};

/** The parts that stand in the table only when they are not zero. */
const ONLY_WHEN_PAID: ReadonlySet<string> = new Set(["markout", "stop_overrun", "priority"]);

/** The line that is no payment (src/leaks.ts `paidLeaks` keeps it out of the sums). */
const APART = "markout";

/** The audit's lines as the page lays them: the fees split in the exchange's and KERF's, priority only when something was paid, and the markout at 30 s apart, the last. */
export function costParts(
  total: LeakLine,
  main: LeakId | null,
  hidden: boolean,
): CostPart[] {
  const views = new Map(
    leakViews(total, main).map((view) => [view.id as string, view]),
  );
  const exchange = total.fees_usd - total.kerf_fee_usd;
  const rows: {
    id: string;
    label: string;
    usd: number | null;
    measured: string;
    what: string;
    isMain: boolean;
  }[] = [];
  const view = (id: LeakId) => views.get(id)!;
  const what = (id: LeakId) =>
    LEAK_LINES.find((line) => line.id === id)?.what ?? "";
  rows.push({
    id: "fees",
    label: "Hyperliquid's fee",
    usd: exchange,
    measured: view("fees").measured,
    what: what("fees"),
    isMain: main === "fees",
  });
  rows.push({
    id: "spread",
    label: "Spread",
    usd: total.spread_usd,
    measured: view("spread").measured,
    what: what("spread"),
    isMain: main === "spread",
  });
  rows.push({
    id: "slippage",
    label: "Slippage",
    usd: total.slippage_usd,
    measured: view("slippage").measured,
    what: what("slippage"),
    isMain: main === "slippage",
  });
  rows.push({
    id: "funding",
    label: "Funding",
    usd: total.funding_usd,
    measured: "",
    what: what("funding"),
    isMain: main === "funding",
  });
  rows.push({
    id: "kerf",
    label: "KERF fee",
    usd: total.kerf_fee_usd,
    measured: "",
    what: "KERF's builder fee: part of the fees of the range, charged on the fills of KERF's post-only algorithm orders",
    isMain: false,
  });
  rows.push({
    id: "stop_overrun",
    label: "Past your stop",
    // no stop filled: nothing ran past a trigger, a cost of zero
    usd: total.stop_overrun_usd ?? 0,
    measured: view("stop_overrun").measured,
    what: what("stop_overrun"),
    isMain: main === "stop_overrun",
  });
  rows.push({
    id: "priority",
    label: "Priority",
    usd: total.priority_usd,
    measured: "",
    what: what("priority"),
    isMain: main === "priority",
  });
  // the last one, under the line: no payment
  rows.push({
    id: APART,
    label: (total.markout_usd ?? 0) < 0 ? "Moved your way" : "Moved against you",
    usd: total.markout_usd,
    measured: view("markout").measured,
    what: what("markout"),
    isMain: false,
  });
  // a line nothing was measured on (fills of an older journal, a markout not yet 30 s old) is left out, not drawn as a dash
  const measured = rows.filter(
    (row) => row.usd != null && !(ONLY_WHEN_PAID.has(row.id) && Math.abs(row.usd) < 0.0005),
  );
  const largest = Math.max(0, ...measured.filter((row) => row.id !== APART).map((row) => Math.abs(row.usd ?? 0)));
  return measured.map((row) => {
    const usd = row.usd;
    const zero = usd == null || Math.abs(usd) < 0.0005;
    const gain = usd != null && usd < -0.0005;
    return {
      id: row.id,
      label: row.label,
      usd,
      money: usd == null ? "—" : money(usd, hidden),
      bps: usd == null ? "—" : leakBps(usd, total.volume_usd),
      width: usd != null && largest > 0 && row.id !== APART ? Math.abs(usd) / largest : 0,
      main: row.isMain && !zero,
      gain,
      apart: row.id === APART,
      how: (gain ? HOW_GAIN[row.id] : undefined) ?? HOW[row.id] ?? "",
      title: `${row.what}${row.measured ? ` (${row.measured})` : ""}`,
    };
  });
}

export interface CostCallout {
  lead: string;
  rest: string;
}

/** What to do about the largest part, in one phrase. */
const ADVICE: Partial<Record<LeakId, string>> = {
  fees: "A limit order pays the lower fee.",
  spread: "A limit order waits for the price instead of paying the gap.",
  // "a smaller order moves the price less" was said of a $100 order too: the audit does not know what stood at the best price, so it is not said
  slippage: "A limit order sets the worst price you accept.",
  funding: "Closing before the funding hour avoids the payment.",
  stop_overrun: "A stop farther from thin prices is filled closer to its price.",
};
/** the part as the sentence names it */
const MOSTLY: Partial<Record<LeakId, string>> = {
  fees: "Hyperliquid's fee",
  spread: "the spread",
  slippage: "slippage",
  funding: "funding",
  stop_overrun: "stops filled past their price",
  priority: "priority fees",
};

/** Hyperliquid's base rates are 4.5 bps for a market order and 1.5 for a limit order that waited (docs/fees.md): the first pays three times the second. */
export const TAKER_TIMES_MAKER = 3;

/** The one advice of the page: the largest part of the cost, and what would have made it less. Null when nothing was filled. */
export function costCallout(
  leaks: Leaks,
  journal: JournalRow | null,
  hidden: boolean,
): CostCallout | null {
  const total = leaks.total;
  if (total.fills === 0) return null;
  const main = leaks.main;
  if (!main) return { lead: "Nothing in this range cost you money.", rest: "" };
  const parts = costParts(total, main, hidden);
  const usd = parts.find((entry) => entry.id === main)?.usd ?? null;
  const most = (part: number) => total.total_usd > 0 && part / total.total_usd > 0.5;
  const plain = `${usd != null && most(usd) ? "Most of it is" : "The largest part is"} ${MOSTLY[main] ?? main}.`;
  if (main !== "fees" || usd == null || !journal || !(journal.trades > 0) || !Number.isFinite(journal.maker_pct))
    return { lead: plain, rest: ` ${ADVICE[main] ?? ""}`.trimEnd() };
  // whose fee it was is a matter of the fee, not of the volume: a dollar at market pays three times a dollar that waited
  const taker = (100 - journal.maker_pct) * TAKER_TIMES_MAKER;
  const maker = journal.maker_pct;
  if (taker <= maker) return { lead: plain, rest: " Most of your volume went by limit orders, which already pay the lower fee." };
  const market = usd * (taker / (taker + maker));
  // the sentence is about the market orders' part alone, so that part has to be the most, or the largest, by itself
  const largest = parts.every((entry) => entry.id === "fees" || (entry.usd ?? 0) < market);
  const named = most(market) || largest;
  const lead = named ? `${most(market) ? "Most of it is" : "The largest part is"} Hyperliquid's fee on market orders.` : plain;
  // half of them at a third of the fee: a third of what they paid
  const less = (market * (1 - 1 / TAKER_TIMES_MAKER)) / 2;
  const them = named ? "them" : "the market orders";
  return less >= 0.005 && !hidden
    ? { lead, rest: ` Sending half of ${them} as Smart Maker would have cost about ${leakMoney(less)} less in fees.` }
    : { lead, rest: " A limit order, or Smart Maker, pays the lower fee." };
}

// ---- by market, by hour ----

export interface MarketLine {
  key: string;
  name: string;
  fills: number;
  volume: number;
  /** the share of the volume filled as a maker, 0..100; null when the journal has no row for the market */
  makerPct: number | null;
  fees: number;
  spread: number | null;
  slippage: number | null;
  markout: number | null;
  funding: number;
  kerf: number;
  total: number;
  bps: number | null;
}

const bpsOf = (row: LeakLine): number | null =>
  row.volume_usd > 0 ? (row.total_usd / row.volume_usd) * 10_000 : null;

/** The markets that had a fill, the dearest first (by bps of their volume): the audit's rows with the journal's maker share beside them. */
export function marketLines(
  leaks: Leaks,
  journal: readonly JournalRow[] | null,
): MarketLine[] {
  const maker = new Map(
    (journal ?? []).map((row) => [
      row.coin,
      row.trades > 0 ? row.maker_pct : null,
    ]),
  );
  return leaks.by_market
    .filter((row: LeakRow) => row.fills > 0)
    .map((row) => ({
      key: row.key,
      name: row.name,
      fills: row.fills,
      volume: row.volume_usd,
      makerPct: maker.get(row.key) ?? null,
      fees: row.fees_usd - row.kerf_fee_usd,
      spread: row.spread_usd,
      slippage: row.slippage_usd,
      markout: row.markout_usd,
      funding: row.funding_usd,
      kerf: row.kerf_fee_usd,
      total: row.total_usd,
      bps: bpsOf(row),
    }))
    .sort(
      (a, b) =>
        (b.bps ?? -Infinity) - (a.bps ?? -Infinity) || b.total - a.total,
    );
}

export interface HourBar {
  key: string;
  fills: number;
  usd: number;
  bps: number | null;
  /** 0..1 against the dearest hour; 0 for an hour without a fill or a gain */
  height: number;
  dearest: boolean;
}

/** The 24 hours of the UTC day, each bar its cost in bps of its own volume; the dearest hour marked. */
export function hourBarsBps(hours: readonly LeakRow[]): {
  bars: HourBar[];
  dearest: HourBar | null;
} {
  const rows = hours.map((row) => ({
    key: row.key,
    fills: row.fills,
    usd: row.total_usd,
    bps: row.fills > 0 ? bpsOf(row) : null,
  }));
  const top = rows.reduce<(typeof rows)[number] | null>(
    (best, row) =>
      row.bps != null &&
      row.bps > 0 &&
      (best == null || row.bps > (best.bps ?? 0))
        ? row
        : best,
    null,
  );
  const bars = rows.map((row) => ({
    ...row,
    height: row.bps != null && row.bps > 0 && top?.bps ? row.bps / top.bps : 0,
    dearest: top != null && row.key === top.key,
  }));
  return { bars, dearest: bars.find((bar) => bar.dearest) ?? null };
}

// ---- the scorecard and the forecast ----

export interface ScoreTile {
  id: string;
  label: string;
  value: string;
  note: string;
  ink: CostInk;
  title: string;
}

const inkOf = (value: number | null | undefined, epsilon = 0.004): CostInk =>
  value == null || !Number.isFinite(value)
    ? "dim"
    : value > epsilon
      ? "lime"
      : value < -epsilon
        ? "red"
        : "fg";

/** The four tiles of the session's execution scorecard: what execution did for the session, against what KERF charged. */
/** The scorecard in one phrase, for its folded line. */
export function scoreSummary(card: Scorecard | null | undefined): string {
  const sent = card?.maker_sent ?? 0;
  if (!card || sent === 0) return "no Smart Maker order this session";
  const p50 = card.maker_fill_p50_s;
  return `Smart Maker ${card.maker_filled ?? 0} of ${sent} filled${p50 == null ? "" : `, median ${p50 < 10 ? p50.toFixed(1) : Math.round(p50)} s`}`;
}

export function scoreTiles(
  card: Scorecard,
  _feeSavings: number | null,
  hidden: boolean,
): ScoreTile[] {
  const signed = (usd: number | null | undefined) =>
    hidden ? HIDDEN : signedMoney(usd);
  const sent = card.maker_sent ?? 0;
  const filled = card.maker_filled ?? 0;
  const crossed = card.maker_crossed ?? 0;
  const p50 = card.maker_fill_p50_s ?? null;
  const p90 = card.maker_fill_p90_s ?? null;
  const secs = (s: number) => (s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`);
  return [
    {
      id: "smart-maker",
      label: "Smart Maker",
      value: `${filled} / ${sent}`,
      note: "filled / sent, this session",
      ink: "fg",
      title:
        "Smart Maker tasks of this session that sent an order, and how many of them filled whole",
    },
    {
      id: "anti-snipe",
      label: "Anti-Snipe",
      value: `${card.retreats} retreat${card.retreats === 1 ? "" : "s"}`,
      note:
        card.confirmed_pct != null && Number.isFinite(card.confirmed_pct)
          ? `${Math.round(card.confirmed_pct)}% confirmed · est. ${signed(card.shield_saved_usd)} kept`
          : `est. ${signed(card.shield_saved_usd)} kept`,
      ink: card.retreats > 0 ? "lime" : "fg",
      title:
        "Retreats ahead of a move; a retreat is confirmed when the price then moved through the old level within 3 s. The dollar figure estimates the adverse selection avoided.",
    },
    {
      id: "time-to-fill",
      label: "Time to fill",
      value: p50 == null ? "0 filled" : secs(p50),
      note: p50 == null ? "no Smart Maker fill yet" : `median, p90 ${secs(p90 ?? p50)}`,
      ink: p50 == null ? "dim" : "fg",
      title:
        "From the start of a Smart Maker task to its last fill, over the tasks of this session that filled whole",
    },
    {
      id: "crossed",
      label: "Crossed at end",
      value: String(crossed),
      note: `of ${sent} task${sent === 1 ? "" : "s"}`,
      ink: crossed > 0 ? "amber" : "fg",
      title:
        "Smart Maker tasks that crossed the spread at their end (the urgency or a deadline's take) instead of filling as a maker",
    },
  ];
}

export interface ForecastRow {
  horizon: number;
  /** the share of the orders filled in full as a maker within the horizon, 0..1 */
  fact: number | null;
  /** what the model forecast of them at the send, 0..1 */
  forecast: number | null;
  orders: number;
}

/** Forecast against fact for each horizon: the buckets' orders counted together. */
export function forecastRows(
  fit: Pick<QueueFit, "calibration"> | null,
): ForecastRow[] {
  return FIT_HORIZONS.map((horizon) => {
    const buckets =
      fit?.calibration.find((entry) => entry.horizon_s === horizon)?.buckets ??
      [];
    let orders = 0;
    let fact = 0;
    let forecast = 0;
    for (const bucket of buckets) {
      if (
        bucket.orders <= 0 ||
        bucket.filled == null ||
        bucket.forecast == null
      )
        continue;
      orders += bucket.orders;
      fact += bucket.filled * bucket.orders;
      forecast += bucket.forecast * bucket.orders;
    }
    return {
      horizon,
      fact: orders > 0 ? fact / orders : null,
      forecast: orders > 0 ? forecast / orders : null,
      orders,
    };
  });
}

/** The net value line of the scorecard: execution value, KERF's fee, what is left. */
export function netValue(
  card: Scorecard,
  hidden: boolean,
): { value: string; kerf: string; net: string; ink: CostInk; empty: boolean } {
  const shown = (usd: number) => (hidden ? HIDDEN : signedMoney(usd));
  return {
    value: hidden ? HIDDEN : leakMoney(card.value_usd),
    kerf: hidden ? HIDDEN : signedMoney(-card.kerf_fee_usd),
    net: shown(card.net_usd),
    ink: inkOf(card.net_usd, 0),
    empty: card.fills === 0,
  };
}
