// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The receipt of an order (v1.3): what the desk estimated when it was sent next to what its fills cost. Pure: no page, no
// store. The figures are the core's (`GET /api/cost/receipt?est=`, crates/kerf/src/receipt.rs); here they become the rows of
// the dialog.

import type { Urgency } from "./deskShell.ts";
import type { WayKind } from "./estimate.ts";

/** One column of the receipt. */
export interface ReceiptColumn {
  /** fees plus the price against the mid at the start */
  usd: number;
  bps: number | null;
  fees_usd: number;
  price_usd: number;
  /** from the start to the last fill (an order filled whole), or the estimate's median time */
  seconds: number | null;
}

/** The core's answer. */
export interface Receipt {
  id: number;
  t_ms: number;
  owner: string;
  coin: string;
  name: string;
  side: "buy" | "sell";
  way: WayKind;
  urgency: Urgency | null;
  sz: number;
  notional_usd: number;
  mid: number;
  filled_sz: number;
  filled_usd: number;
  /** 0..100 */
  filled_pct: number;
  fills: number;
  maker_pct: number | null;
  /** the estimate as it was made, for the whole size */
  estimate: { usd: number; p25_usd: number | null; p75_usd: number | null; median_s: number | null; chance: number | null; within_s: number | null };
  /** the estimate for the part that filled */
  expected: ReceiptColumn;
  actual: ReceiptColumn | null;
  /** actual less expected */
  diff: ReceiptColumn | null;
  in_range: boolean | null;
  taker_usd: number;
  saved_vs_taker_usd: number | null;
  unpriced_fees: number;
  markout_30s_usd: number | null;
  markout_fills: number;
  /** what the market did between the send and the fills, as a cost of this order (a plus: against it); null when not known */
  wait_usd?: number | null;
  wait_bps?: number | null;
  /** the difference from the estimate with that move taken out */
  diff_less_wait_usd?: number | null;
  diff_less_wait_bps?: number | null;
  lines: string[];
  network?: string;
  mode?: string;
}

/** Dollars of a receipt: cents, and a third decimal under ten cents ("$0.21", "$0.042", "-$0.05"). */
export function receiptMoney(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return "—";
  const abs = Math.abs(usd);
  const text = abs >= 0.095 || abs < 0.0005 ? abs.toFixed(2) : abs.toFixed(3);
  return `${usd < 0 && Number(text) > 0 ? "-" : ""}$${text}`;
}

const signed = (usd: number | null | undefined): string => {
  if (usd == null || !Number.isFinite(usd)) return "—";
  const text = receiptMoney(Math.abs(usd));
  return Number(text.slice(1)) === 0 ? text : `${usd > 0 ? "+" : "−"}${text}`;
};

const bpsText = (bps: number | null | undefined, sign = false): string => (bps == null || !Number.isFinite(bps) ? "—" : `${sign && bps > 0.05 ? "+" : bps < -0.05 ? "−" : ""}${Math.abs(bps).toFixed(1)} bps`);

/** "under 1 s", "25 s", "2.5 min". */
export function receiptSeconds(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return "—";
  if (s < 1) return "under 1 s";
  return s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`;
}

const WAY: Readonly<Record<WayKind, string>> = { taker: "Taker", smart_maker: "Smart Maker", twap: "TWAP" };
const URGENCY: Readonly<Record<Urgency, string>> = { passive: "Passive", normal: "Normal", urgent: "Urgent", now: "Now" };

/** "BUY 0.01 BTC · Smart Maker · Normal": what the order was. */
export function receiptHead(receipt: Receipt): string {
  const way = receipt.way === "smart_maker" && receipt.urgency ? `${WAY[receipt.way]} · ${URGENCY[receipt.urgency]}` : WAY[receipt.way];
  return `${receipt.side.toUpperCase()} ${receipt.sz} ${receipt.name || receipt.coin} · ${way}`;
}

export interface ReceiptRow {
  id: "cost" | "bps" | "fees" | "price" | "wait" | "time";
  label: string;
  hint: string;
  estimate: string;
  actual: string;
  diff: string;
  /** the difference cost money (worse), saved it (better), or neither */
  tone: "worse" | "better" | "even";
}

const toneOf = (diff: number | null | undefined, even: number): ReceiptRow["tone"] => (diff == null || !Number.isFinite(diff) || Math.abs(diff) < even ? "even" : diff > 0 ? "worse" : "better");

/** The table of the receipt: the same lines by estimate and by fact, and the difference. */
export function receiptRows(receipt: Receipt): ReceiptRow[] {
  const rows = receiptTable(receipt);
  if (receipt.actual == null || receipt.wait_usd == null) return rows;
  // the part of the price that is the market's own move: no estimate names it ahead, so its column of the estimate is empty
  const wait: ReceiptRow = {
    id: "wait",
    label: "of it, market move",
    hint: "The mid's move between the send and the fills, as a cost of this order: the price of the wait. No estimate can name it ahead - the estimate's range is its allowance. The rest of the price is the fills against the mid of their own moment.",
    estimate: "—",
    actual: receiptMoney(receipt.wait_usd),
    diff: "—",
    tone: toneOf(receipt.wait_usd, 0.0005),
  };
  return rows.flatMap((row) => (row.id === "price" ? [row, wait] : [row]));
}

function receiptTable(receipt: Receipt): ReceiptRow[] {
  const { expected, actual, diff } = receipt;
  return [
    { id: "cost", label: "Cost", hint: "Fees plus the price against the mid when the order was sent", estimate: `≈ ${receiptMoney(expected.usd)}`, actual: receiptMoney(actual?.usd), diff: signed(diff?.usd), tone: toneOf(diff?.usd, 0.0005) },
    { id: "bps", label: "in bps", hint: "The same cost against the order's size", estimate: bpsText(expected.bps), actual: bpsText(actual?.bps), diff: bpsText(diff?.bps, true), tone: toneOf(diff?.bps, 0.05) },
    { id: "fees", label: "Fees", hint: "The exchange's fee and KERF's, a rebate taken off", estimate: receiptMoney(expected.fees_usd), actual: receiptMoney(actual?.fees_usd), diff: signed(diff?.fees_usd), tone: toneOf(diff?.fees_usd, 0.0005) },
    { id: "price", label: "Price vs mid", hint: "The fill price against the mid when the order was sent: a minus is a price better than the mid", estimate: receiptMoney(expected.price_usd), actual: receiptMoney(actual?.price_usd), diff: signed(diff?.price_usd), tone: toneOf(diff?.price_usd, 0.0005) },
    { id: "time", label: "Time", hint: "From the start to the last fill, against the time half of such orders are done within", estimate: expected.seconds == null ? "—" : `~${receiptSeconds(expected.seconds)}`, actual: receiptSeconds(actual?.seconds), diff: diff?.seconds == null ? "—" : `${diff.seconds > 0 ? "+" : "−"}${receiptSeconds(Math.abs(diff.seconds))}`, tone: toneOf(diff?.seconds, 1) },
  ];
}

/**
 * How much of the order filled, in words: "whole", "99.6%", "40%". A part is never written as the whole: 99.6% rounded to a whole number read
 * "Filled 100%" beside an order that had not filled whole (v1.3.1). One decimal, cut and not rounded up, and none where it is a zero.
 */
export function filledText(pct: number): string {
  if (pct >= 99.95) return "whole";
  if (pct > 0 && pct < 0.1) return "under 0.1%";
  const cut = Math.floor(pct * 10 + 1e-9) / 10;
  return `${Number.isInteger(cut) ? cut.toFixed(0) : cut.toFixed(1)}%`;
}

/** The facts under the table, one per line. */
export function receiptFacts(receipt: Receipt): string[] {
  const facts: string[] = [];
  if (receipt.fills === 0) {
    facts.push("Nothing of the order has filled.");
    return facts;
  }
  const maker = receipt.maker_pct == null ? "" : `, ${Math.round(receipt.maker_pct)}% of it as a maker`;
  facts.push(`Filled ${filledText(receipt.filled_pct)} in ${receipt.fills} fill${receipt.fills === 1 ? "" : "s"}${maker}.`);
  if (receipt.in_range != null) {
    const low = receipt.estimate.p25_usd;
    const high = receipt.estimate.p75_usd;
    const range = low != null && high != null && receipt.filled_pct >= 99.95 ? ` (${receiptMoney(low)} – ${receiptMoney(high)})` : "";
    facts.push(receipt.in_range ? `The cost is inside the range half of such orders were expected to land in${range}.` : `The cost is outside the range half of such orders were expected to land in${range}.`);
  }
  if (receipt.wait_usd != null && receipt.diff_less_wait_usd != null) {
    const wait = receipt.wait_usd;
    const rest = receipt.diff_less_wait_usd;
    const moved = Math.abs(wait) < 0.0005 ? "The market did not move while the order waited" : `The market moved ${receiptMoney(Math.abs(wait))} ${wait > 0 ? "against the order" : "the order's way"} while it waited`;
    const apart = Math.abs(rest) < 0.0005 ? "the cost was as estimated" : `the cost was ${receiptMoney(Math.abs(rest))} ${rest > 0 ? "above" : "below"} the estimate`;
    facts.push(`${moved}; apart from that ${apart}.`);
  }
  // a market order is not compared with a market order: that would be this order against its own estimate, which the Cost row already is (v1.3.1)
  if (receipt.saved_vs_taker_usd != null && receipt.way !== "taker") {
    const saved = receipt.saved_vs_taker_usd;
    facts.push(`A market order was estimated at ${receiptMoney(receipt.taker_usd)}: ${saved >= 0 ? `this one cost ${receiptMoney(saved)} less` : `this one cost ${receiptMoney(-saved)} more`}.`);
  }
  if (receipt.markout_30s_usd != null) {
    const all = receipt.markout_fills >= receipt.fills ? "" : ` (${receipt.markout_fills} of ${receipt.fills} fills measured)`;
    facts.push(`30 s after the fills the price had moved ${receiptMoney(Math.abs(receipt.markout_30s_usd))} ${receipt.markout_30s_usd >= 0 ? "the order's way" : "against it"}${all}.`);
  }
  if (receipt.unpriced_fees > 0) facts.push(`${receipt.unpriced_fees} fill${receipt.unpriced_fees === 1 ? "" : "s"} came without a fee from the exchange: the fees here are a lower bound.`);
  return facts;
}

/** The receipt's address: by the estimate's id. */
export const receiptUrl = (est: number): string => `/api/cost/receipt?est=${est}`;
