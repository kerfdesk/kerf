// The Execution Journal of the Scorecard: its ranges, the two addresses it reads and how a row
// is written. No DOM and no React in here, so it is tested on its own (tests/journal.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtCompact, fmtSignedBps, fmtSignedUsd, fmtUsd } from "./format.ts";
import type { Journal, JournalRange, JournalRow } from "./types";

export const JOURNAL_RANGES: JournalRange[] = ["session", "7d", "30d", "all"];

const RANGE_LABEL: Record<JournalRange, string> = { session: "Session", "7d": "7D", "30d": "30D", all: "All" };

const RANGE_HINT: Record<JournalRange, string> = {
  session: "fills since this KERF session started",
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

export function journalUrl(range: JournalRange): string {
  return `/api/journal?range=${range}`;
}

/** The fills of the range as a CSV file (a plain download link). */
export function journalCsvUrl(range: JournalRange): string {
  return `/api/journal.csv?range=${range}`;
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

export interface JournalCells {
  name: string;
  trades: string;
  volume: string;
  maker: string;
  saved: string;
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
  ].join(" · ");
  return {
    name,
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
