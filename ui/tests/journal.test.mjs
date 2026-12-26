import assert from "node:assert/strict";
import { test } from "node:test";
import { JOURNAL_RANGES, fileLine, fmtBytes, journalCells, journalCsvUrl, journalMoney, journalUrl, parseRange, rangeHint, rangeLabel } from "../src/journal.ts";

const row = (extra = {}) => ({
  coin: "xyz:NVDA",
  name: "xyz:NVDA",
  trades: 42,
  volume_usd: 125_400,
  maker_pct: 87.4,
  saved_vs_taker_usd: 41.27,
  saved_vs_twap_usd: 3.5,
  fees_usd: 18.812,
  builder_fees_usd: 6.27,
  realized_pnl_usd: 120.5,
  net_pnl_usd: 101.688,
  markout_5s_bps: 0.84,
  markout_30s_bps: -1.26,
  ...extra,
});

test("the ranges, in the order of the chips", () => {
  assert.deepEqual(JOURNAL_RANGES, ["session", "today", "7d", "30d", "all"]);
  assert.deepEqual(JOURNAL_RANGES.map(rangeLabel), ["Session", "Today", "7D", "30D", "All"]);
  for (const range of JOURNAL_RANGES) assert.ok(rangeHint(range).length > 0, range);
});

test("a remembered range is read back, anything else is the session", () => {
  for (const range of JOURNAL_RANGES) assert.equal(parseRange(range), range);
  assert.equal(parseRange("7D"), "7d");
  assert.equal(parseRange(" All "), "all");
  for (const text of [null, undefined, "", "90d", "week", "session;drop", "7"]) assert.equal(parseRange(text), "session", `"${text}"`);
});

test("the journal and its CSV are asked for with the range", () => {
  // the day begins at the hour the desk was told (00:00 UTC unless the person chose another)
  assert.equal(journalUrl("today", 21), "/api/journal?range=today&start_h=21");
  assert.equal(journalUrl("30d", 21), "/api/journal?range=30d");
  assert.deepEqual(JOURNAL_RANGES.map((range) => journalUrl(range)), ["/api/journal?range=session", "/api/journal?range=today", "/api/journal?range=7d", "/api/journal?range=30d", "/api/journal?range=all"]);
  assert.deepEqual(JOURNAL_RANGES.map((range) => journalCsvUrl(range)), [
    "/api/journal.csv?range=session",
    "/api/journal.csv?range=today",
    "/api/journal.csv?range=7d",
    "/api/journal.csv?range=30d",
    "/api/journal.csv?range=all",
  ]);
});

test("a row: name, trades, compact volume, maker share, signed money", () => {
  const cells = journalCells(row());
  assert.equal(cells.name, "xyz:NVDA");
  assert.equal(cells.trades, "42");
  assert.equal(cells.volume, "$125.4K");
  assert.equal(cells.maker, "87%");
  assert.equal(cells.saved, "+$41.27");
  assert.equal(cells.net, "+$101.69");
});

test("fees, builder fees and what has no column are in the row's title", () => {
  assert.equal(
    journalCells(row()).title,
    "xyz:NVDA: fees $18.81, of which builder fees $6.27 · realized PnL +$120.50 · saved vs TWAP +$3.50 · markout +5s +0.8 bps, +30s -1.3 bps",
  );
  const cents = journalCells(row({ fees_usd: 0.0312, builder_fees_usd: 0.0104, markout_5s_bps: null, markout_30s_bps: null })).title;
  assert.ok(cents.includes("fees $0.0312, of which builder fees $0.0104"), cents);
  assert.ok(cents.endsWith("markout +5s —, +30s —"), cents);
});

test("a spot market shows its name, the total row is named", () => {
  assert.equal(journalCells(row({ coin: "@107", name: "HYPE/USDC" })).name, "HYPE/USDC");
  assert.equal(journalCells(row({ coin: "BTC", name: "" })).name, "BTC");
  const total = journalCells(row({ coin: "*", name: "", trades: 1234 }));
  assert.equal(total.name, "Total");
  assert.equal(total.trades, "1,234");
  assert.ok(total.title.startsWith("Total: fees "));
});

test("a record that carries only its spot coin takes the name the market list knows now", () => {
  const cells = journalCells(row({ coin: "@107", name: "@107" }), "HYPE/USDC");
  assert.equal(cells.name, "HYPE/USDC");
  assert.ok(cells.title.startsWith("HYPE/USDC: fees "), cells.title);
  // a name the journal has wins; without either the coin stays
  assert.equal(journalCells(row({ coin: "@107", name: "HYPE/USDC" }), "OTHER/USDC").name, "HYPE/USDC");
  assert.equal(journalCells(row({ coin: "@150", name: "" }), undefined).name, "@150");
  assert.equal(journalCells(row({ coin: "*", name: "*" }), "x").name, "Total");
});

test("a row without trades has no maker share", () => {
  const cells = journalCells(row({ trades: 0, volume_usd: 0, maker_pct: 0, saved_vs_taker_usd: 0, net_pnl_usd: 0 }));
  assert.equal(cells.maker, "—");
  assert.equal(cells.volume, "$0");
  assert.equal(cells.saved, "$0.00");
  assert.equal(cells.net, "$0.00");
});

test("money fits its column: cents, 4 decimals under a dollar, compact from $10,000", () => {
  assert.equal(journalMoney(-0.0024), "-$0.0024");
  assert.equal(journalMoney(0.5), "+$0.5000");
  assert.equal(journalMoney(-12.345), "-$12.35");
  assert.equal(journalMoney(9999.99), "+$9,999.99");
  assert.equal(journalMoney(10_000), "+$10.0K");
  assert.equal(journalMoney(-2_340_000), "-$2.3M");
  assert.equal(journalMoney(-0.00001), "$0.0000", "a loss of a thousandth of a cent is an unsigned zero, never a plus");
  assert.equal(journalMoney(null), "—");
  assert.equal(journalMoney(NaN), "—");
});

test("the file line: name, size and limit", () => {
  assert.equal(fileLine({ name: "journal-testnet-paper.jsonl", bytes: 12_700, records: 310, limit_bytes: 8 * 1024 * 1024 }), "journal-testnet-paper.jsonl · 12.4 KB of 8.0 MB");
  assert.equal(fmtBytes(0), "0 B");
  assert.equal(fmtBytes(512), "512 B");
  assert.equal(fmtBytes(1024), "1.0 KB");
  assert.equal(fmtBytes(1024 * 1024 - 1), "1.0 MB");
  assert.equal(fmtBytes(3 * 1024 * 1024), "3.0 MB");
  assert.equal(fmtBytes(-1), "—");
  assert.equal(fmtBytes(undefined), "—");
});
