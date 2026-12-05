// Offline data import: file names and sizes, how a dataset reads in the list, and which source a request names. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COLUMN_HELP, DEFAULT_IMPORT_LIMITS, datasetLine, datasetTitle, fileProblem, findDataset, formatOfName, intervalText, pickedDataset, sizeText, sourceBlocked, sourcePart, spanText } from "../src/dataImport.ts";

const dataset = (patch = {}) => ({ id: "a1-bcd", name: "btc-1m.csv", format: "csv", bars: 1440, first_ms: Date.UTC(2026, 10, 1), last_ms: Date.UTC(2026, 10, 1, 23, 59), interval_ms: 60_000, columns: { time: "ts", open: "o", high: "h", low: "l", close: "c", volume: "vol" }, skipped_rows: 2, imported_ms: 0, has_volume: true, has_flow: false, ...patch });

test("a file is csv or parquet by its name, and is refused before it is sent when it is empty or too large", () => {
  assert.equal(formatOfName("btc.CSV"), "csv");
  assert.equal(formatOfName("btc.txt"), "csv");
  assert.equal(formatOfName("btc.parquet"), "parquet");
  assert.equal(formatOfName("btc.pq"), "parquet");
  assert.equal(formatOfName("btc.xlsx"), null);
  assert.equal(formatOfName("btc"), null);
  assert.equal(fileProblem({ name: "btc.csv", size: 1000 }), null);
  assert.match(fileProblem({ name: "btc.xlsx", size: 1000 }), /a file is \.csv or \.parquet/);
  assert.match(fileProblem({ name: "btc.csv", size: 0 }), /is empty/);
  assert.equal(fileProblem({ name: "big.csv", size: 70 * 1024 * 1024 }), "big.csv is 70 MiB: the most is 64 MiB");
  assert.equal(fileProblem({ name: "big.csv", size: 70 * 1024 * 1024 }, { ...DEFAULT_IMPORT_LIMITS, max_bytes: 100 * 1024 * 1024 }), null);
  assert.equal(sizeText(1536), "2 KiB");
  assert.equal(sizeText(5 * 1024 * 1024 + 1), "5.0 MiB");
  assert.equal(sizeText(12), "12 B");
});

test("the help lists every column name of the brief", () => {
  const help = COLUMN_HELP.join(" ");
  for (const name of ["time", "timestamp", "date", "datetime", "open_time", "t", "open", "high", "low", "close", "price", "volume", "buy_volume", "sell_volume", "oi", "funding"]) assert.ok(help.includes(name), name);
  assert.match(help, /unix seconds, milliseconds, microseconds or nanoseconds, or ISO 8601 in UTC/i);
  assert.match(help, /200,000 bars and 64 MiB, 32 files/);
});

test("a dataset reads as one line with its gap and span, and its tooltip says what the desk made of the file", () => {
  assert.equal(intervalText(60_000), "1m");
  assert.equal(intervalText(14_400_000), "4h");
  assert.equal(intervalText(86_400_000), "1d");
  assert.equal(intervalText(1000), "1s");
  assert.equal(intervalText(90_000), "90s", "a gap that is no whole minute");
  assert.equal(intervalText(37_500), "37.5s");
  assert.equal(intervalText(0), "?");
  assert.equal(spanText(Date.UTC(2026, 10, 1), Date.UTC(2026, 10, 1, 23)), "2026-11-01");
  assert.equal(spanText(Date.UTC(2026, 10, 1), Date.UTC(2026, 10, 9)), "2026-11-01 to 2026-11-09");
  assert.equal(datasetLine(dataset()), "btc-1m.csv · 1,440 bars of 1m · 2026-11-01");
  assert.equal(datasetTitle(dataset()), "CSV, 1,440 bars\ncolumns: time <- ts, open <- o, high <- h, low <- l, close <- c, volume <- vol\n2 rows skipped (no bar)\nhas volume");
  assert.match(datasetTitle(dataset({ skipped_rows: 0, has_volume: false })), /no row skipped\nprices only$/);
  assert.match(datasetTitle(dataset({ has_flow: true })), /has volume and buy \/ sell flow$/);
});

test("the source: the dataset rides along only when the file is the source, and one is always picked while any is listed", () => {
  assert.deepEqual(sourcePart("market", "a1-bcd"), {});
  assert.deepEqual(sourcePart("file", "a1-bcd"), { dataset: "a1-bcd" });
  assert.deepEqual(sourcePart("file", null), {});
  const list = [dataset({ id: "new" }), dataset({ id: "old" })];
  assert.equal(pickedDataset(list, "old"), "old");
  assert.equal(pickedDataset(list, "gone"), "new", "the picked one was removed: the newest");
  assert.equal(pickedDataset([], "old"), null);
  assert.equal(sourceBlocked("market", [], null), null);
  assert.match(sourceBlocked("file", [], null), /no file is imported yet/);
  assert.equal(sourceBlocked("file", list, null), null);
  assert.equal(findDataset(list, "old").id, "old");
  assert.equal(findDataset(list, null), undefined);
});
