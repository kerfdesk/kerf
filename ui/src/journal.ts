// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Execution Journal of the Scorecard: its ranges, the two addresses it reads and how a row
// is written. No DOM and no React in here, so it is tested on its own (tests/journal.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtCompact, fmtSignedBps, fmtSignedUsd, fmtUsd } from "./format.ts";
import type { Journal, JournalRange, JournalRow } from "./types";

export const JOURNAL_RANGES: JournalRange[] = ["session", "today", "7d", "30d", "all"];

const RANGE_LABEL: Record<JournalRange, string> = { session: "Session", today: "Today", "7d": "7D", "30d": "30D", all: "All" };

const RANGE_HINT: Record<JournalRange, string> = {
  session: "fills since this KERF session started",
  today: "fills since the day began (00:00 UTC, or the hour set on the Cost page of Review)",
  "7d": "fills of the last 7 days",
  "30d": "fills of the last 30 days",
  all: "every fill the journal file holds",
};

export function rangeLabel(range: JournalRange): string {
  return RANGE_LABEL[range];
}

export function rangeHint(range: JournalRange): string {
  return RANGE_HINT[range];
}

/** A remembered range: anything the journal does not know is the session. */
export function parseRange(text: string | null | undefined): JournalRange {
  const value = (text ?? "").trim().toLowerCase();
  return JOURNAL_RANGES.find((range) => range === value) ?? "session";
}

/** `startH`: the hour of the UTC day at which Today begins (the desk's setting); left out, the day begins at 00:00 UTC. */
export const dayStart = (range: JournalRange, startH?: number): string => (range === "today" && startH ? `&start_h=${startH}` : "");

export function journalUrl(range: JournalRange, startH?: number): string {
  return `/api/journal?range=${range}${dayStart(range, startH)}`;
}

/** The fills of the range as a CSV file (a plain download link). */
export function journalCsvUrl(range: JournalRange, startH?: number): string {
  return `/api/journal.csv?range=${range}${dayStart(range, startH)}`;
}

/** Signed dollars for a narrow column: 4 decimals under $1, cents up to $10,000, compact above. */
export function journalMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return fmtSignedUsd(value);
  const abs = Math.abs(value);
  if (abs >= 10_000) return `${value < 0 ? "-" : "+"}$${fmtCompact(abs)}`;
  return fmtSignedUsd(value, abs > 0 && abs < 1 ? 4 : 2);
}

// a fee of a few cents must not read $0.00
function fee(value: number): string {
  const abs = Math.abs(value);
  return fmtUsd(value, abs > 0 && abs < 1 ? 4 : 2);
}

/**
 * The slippage of a market's fills against the mid their orders were sent at: in bps of the volume that has such a mid, and in
 * dollars a trade. Positive: the fills were worse than the mid. Null when no fill of the row has a figure (and on a core of 1.2).
 */
export function journalSlip(row: JournalRow): { bps: number | null; perTradeUsd: number | null } {
  const cost = row.cost;
  if (!cost || !(cost.slippage_notional_usd > 0) || !Number.isFinite(cost.slippage_usd)) return { bps: null, perTradeUsd: null };
  return { bps: (cost.slippage_usd / cost.slippage_notional_usd) * 10_000, perTradeUsd: row.trades > 0 ? cost.slippage_usd / row.trades : null };
}

/** The columns of the table a click on a header sorts by. */
export type JournalSortKey = "name" | "trades" | "volume" | "maker" | "saved" | "slip" | "funding" | "net";
export interface JournalSort {
  key: JournalSortKey;
  /** the largest first */
  desc: boolean;
}

/** A click on a header: the largest first, then the smallest first, then the journal's own order (by volume). */
export function nextJournalSort(now: JournalSort | null, key: JournalSortKey): JournalSort | null {
  if (!now || now.key !== key) return { key, desc: key !== "name" };
  return now.desc === (key !== "name") ? { key, desc: !now.desc } : null;
}

const SORT_VALUE: Record<Exclude<JournalSortKey, "name">, (row: JournalRow) => number | null> = {
  trades: (row) => row.trades,
  volume: (row) => row.volume_usd,
  maker: (row) => (row.trades > 0 ? row.maker_pct : null),
  saved: (row) => row.saved_vs_taker_usd,
  slip: (row) => journalSlip(row).bps,
  funding: (row) => row.funding_usd ?? 0,
  net: (row) => row.net_pnl_usd,
};

/** The rows in the order asked for; a row without a figure in the column goes last either way. */
export function sortJournalRows(rows: JournalRow[], sort: JournalSort | null): JournalRow[] {
  if (!sort) return rows;
  const sign = sort.desc ? -1 : 1;
  if (sort.key === "name") return [...rows].sort((a, b) => sign * (a.name || a.coin).localeCompare(b.name || b.coin));
  const value = SORT_VALUE[sort.key];
  return [...rows].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    return sign * (x - y);
  });
}

export interface JournalCells {
  name: string;
  trades: string;
  volume: string;
  maker: string;
  saved: string;
  /** the slippage of a trade, on average: in bps of the volume that has a figure */
  slip: string;
  /** funding payments, signed as the cash moved */
  funding: string;
  net: string;
  /** what the table has no column for: fees, realized PnL, the TWAP saving, markouts */
  title: string;
}

/**
 * One row of the table as text; the total row (`coin` "*") is named "Total". A record written
 * while the market was not known carries its coin as its name (`@107`): `known`, the name the
 * market list has now, stands in for it.
 */
export function journalCells(row: JournalRow, known?: string | null): JournalCells {
  const name = row.coin === "*" ? "Total" : row.name && row.name !== row.coin ? row.name : known || row.name || row.coin;
  const title = [
    `${name}: fees ${fee(row.fees_usd)}, of which builder fees ${fee(row.builder_fees_usd)}`,
    `realized PnL ${journalMoney(row.realized_pnl_usd)}`,
    `saved vs TWAP ${journalMoney(row.saved_vs_twap_usd)}`,
    `markout +5s ${fmtSignedBps(row.markout_5s_bps, 1)}, +30s ${fmtSignedBps(row.markout_30s_bps, 1)}`,
    ...(journalSlip(row).perTradeUsd == null ? [] : [`slippage ${journalMoney(row.cost?.slippage_usd)}, ${journalMoney(journalSlip(row).perTradeUsd)} a trade`]),
  ].join(" · ");
  const slip = journalSlip(row);
  return {
    name,
    slip: slip.bps == null ? "—" : fmtSignedBps(slip.bps, 1),
    trades: row.trades.toLocaleString("en-US"),
    volume: `$${fmtCompact(row.volume_usd)}`,
    maker: row.trades > 0 && Number.isFinite(row.maker_pct) ? `${Math.round(row.maker_pct)}%` : "—",
    saved: journalMoney(row.saved_vs_taker_usd),
    funding: journalMoney(row.funding_usd ?? 0),
    net: journalMoney(row.net_pnl_usd),
    title,
  };
}

/** 512 -> "512 B", 12,700 -> "12.4 KB", 3,145,728 -> "3.0 MB" (the unit is chosen after rounding). */
export function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (Number(kb.toFixed(1)) < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** The file line: the journal file's name, its size and the size it rotates at (12.4 KB of 8.0 MB). */
export function fileLine(file: Journal["file"]): string {
  return `${file.name} · ${fmtBytes(file.bytes)} of ${fmtBytes(file.limit_bytes)}`;
}
