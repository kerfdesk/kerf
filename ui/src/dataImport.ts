// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Offline data import: what a file of bars may be called and hold, how a dataset reads in a list, and
// which source (a Hyperliquid market or an imported file) a backtest or a replay asks for. No DOM and no
// React in here, so it is tested on its own (tests/data-import.test.mjs).

import type { Dataset, ImportLimits } from "./types";

/** The desk's limits (`limits` of `GET /api/import`), for a page that has not heard them yet. */
export const DEFAULT_IMPORT_LIMITS: ImportLimits = { max_bytes: 64 * 1024 * 1024, max_bars: 200_000, max_datasets: 32 };

export type DataSource = "market" | "file";

/** The accepted columns, as lines for the help. */
export const COLUMN_HELP: readonly string[] = [
  "A header row names the columns, in any order. The separator is a comma, a semicolon, a tab or a bar.",
  "time: time, timestamp, date, datetime, open_time, t or ts. Unix seconds, milliseconds, microseconds or nanoseconds, or ISO 8601 in UTC (an offset is honored).",
  "open, high, low, close (o, h, l, c; price stands for close). Open, high and low come together, or none of them with close alone.",
  "Optional: volume, buy_volume and sell_volume (both for the flow), oi, funding.",
  "A row that is no bar is skipped and counted; a time given twice keeps its last row. At most 200,000 bars and 64 MiB, 32 files.",
];

export const PARQUET_NOTE = "A Parquet file works the same way, with the same column names.";

/** "csv", "parquet", or null for a file that is neither (by its name). */
export function formatOfName(name: string): "csv" | "parquet" | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (ext === "csv" || ext === "txt") return "csv";
  if (ext === "parquet" || ext === "pq") return "parquet";
  return null;
}

/** Why a file is not sent at all, or null. */
export function fileProblem(file: { name: string; size: number }, limits: ImportLimits = DEFAULT_IMPORT_LIMITS): string | null {
  if (formatOfName(file.name) === null) return `${file.name}: a file is .csv or .parquet`;
  if (file.size === 0) return `${file.name} is empty`;
  if (file.size > limits.max_bytes) return `${file.name} is ${sizeText(file.size)}: the most is ${sizeText(limits.max_bytes)}`;
  return null;
}

export function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

/** The gap between two bars, short: "1m", "4h", "1d"; a gap that is none of those in seconds. */
export function intervalText(ms: number): string {
  if (!(ms > 0)) return "?";
  const units: [number, string][] = [
    [86_400_000, "d"],
    [3_600_000, "h"],
    [60_000, "m"],
    [1000, "s"],
  ];
  for (const [size, unit] of units) if (ms % size === 0 && ms >= size) return `${ms / size}${unit}`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The time a file covers, in UTC days. */
export function spanText(first: number, last: number): string {
  return day(first) === day(last) ? day(first) : `${day(first)} to ${day(last)}`;
}

/** One line of the list: "btc-1m.csv · 120 bars of 1m · 2026-11-01". */
export function datasetLine(dataset: Dataset): string {
  return `${dataset.name} · ${dataset.bars.toLocaleString("en-US")} bars of ${intervalText(dataset.interval_ms)} · ${spanText(dataset.first_ms, dataset.last_ms)}`;
}

/** What the desk made of the file, for a tooltip: the columns it took, the rows it skipped, what the file has besides prices. */
export function datasetTitle(dataset: Dataset): string {
  const columns = Object.entries(dataset.columns)
    .map(([role, column]) => `${role} <- ${column}`)
    .join(", ");
  const extra = [dataset.has_volume ? "volume" : null, dataset.has_flow ? "buy / sell flow" : null].filter(Boolean).join(" and ");
  return [`${dataset.format.toUpperCase()}, ${dataset.bars.toLocaleString("en-US")} bars`, `columns: ${columns}`, dataset.skipped_rows > 0 ? `${dataset.skipped_rows} rows skipped (no bar)` : "no row skipped", extra ? `has ${extra}` : "prices only"].join("\n");
}

/** What a script request carries to name the source: the market's `coin` and `interval` stay (the shape is the same), the dataset is added. */
export function sourcePart(source: DataSource, dataset: string | null): { dataset?: string } {
  return source === "file" && dataset ? { dataset } : {};
}

const minute = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/**
 * What the desk made of a file, row by row, for the preview under the list: the span it covers to the minute
 * (UTC), the bars and their gap, the column of the file each field came from, and the rows that were no bar.
 * Everything here is what the import answered; the bars themselves are not sent back to the page.
 */
export function datasetPreview(dataset: Dataset): { label: string; value: string }[] {
  const columns = Object.entries(dataset.columns).map(([role, column]) => (role === column ? role : `${role} ← ${column}`));
  const has = [dataset.has_volume ? "volume" : null, dataset.has_flow ? "buy / sell flow" : null, dataset.columns.oi ? "open interest" : null, dataset.columns.funding ? "funding" : null].filter(Boolean);
  return [
    { label: "File", value: `${dataset.name} (${dataset.format.toUpperCase()})` },
    { label: "From", value: `${minute(dataset.first_ms)} UTC` },
    { label: "To", value: `${minute(dataset.last_ms)} UTC` },
    { label: "Bars", value: `${dataset.bars.toLocaleString("en-US")} of ${intervalText(dataset.interval_ms)}` },
    { label: "Columns", value: columns.join(", ") },
    { label: "Besides prices", value: has.length > 0 ? has.join(", ") : "nothing: prices only" },
    { label: "Skipped", value: dataset.skipped_rows > 0 ? `${dataset.skipped_rows.toLocaleString("en-US")} rows that were no bar` : "no row" },
  ];
}

/** The dataset to use: the one picked while it is still listed, else the newest. */
export function pickedDataset(list: readonly Dataset[], picked: string | null): string | null {
  if (picked && list.some((dataset) => dataset.id === picked)) return picked;
  return list[0]?.id ?? null;
}

/** Why the "Imported file" source cannot run now, or null. */
export function sourceBlocked(source: DataSource, list: readonly Dataset[], picked: string | null): string | null {
  if (source !== "file") return null;
  if (list.length === 0) return "no file is imported yet: import a CSV or Parquet file first";
  return pickedDataset(list, picked) ? null : "pick an imported file";
}

/** The dataset with this id. */
export function findDataset(list: readonly Dataset[], id: string | null): Dataset | undefined {
  return id ? list.find((dataset) => dataset.id === id) : undefined;
}
