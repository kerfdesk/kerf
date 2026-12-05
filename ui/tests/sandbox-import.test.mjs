// The sandbox's CSV reader: the same rules and words as the desk's own (crates/kerf/src/import.rs). The
// header names the columns, the separator is the one the header has most of, a time is a unix number of any
// unit or an ISO 8601 text, a row that is no bar is skipped and counted. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SimImports, formatOf, parseCsv, parseIso, unixMs } from "../src/demo/importer.ts";

const bytes = (text) => new TextEncoder().encode(text);
const parse = (text) => parseCsv(bytes(text));
const failure = (text) => {
  try {
    parse(text);
  } catch (error) {
    return error.message;
  }
  assert.fail("it should have been refused");
};

test("a time is a unix number in seconds, milliseconds, microseconds or nanoseconds, told by its size", () => {
  assert.equal(unixMs(1_793_491_200), 1_793_491_200_000);
  assert.equal(unixMs(1_793_491_200_000), 1_793_491_200_000);
  assert.equal(unixMs(1_793_491_200_000_000), 1_793_491_200_000);
  assert.equal(unixMs(1_793_491_200_000_000_000), 1_793_491_200_000);
  assert.equal(unixMs(0), null);
  assert.equal(unixMs(-5), null);
  assert.equal(unixMs(Number.NaN), null);
});

test("a time as text is ISO 8601 in UTC, an offset honored, with a space or a T, optional seconds and a fraction", () => {
  const base = Date.UTC(2026, 10, 1, 12, 30);
  assert.equal(parseIso("2026-11-01"), Date.UTC(2026, 10, 1));
  assert.equal(parseIso("2026-11-01 12:30"), base);
  assert.equal(parseIso("2026-11-01T12:30:00Z"), base);
  assert.equal(parseIso("2026-11-01T12:30:15.250Z"), base + 15_250);
  assert.equal(parseIso("2026-11-01T12:30:15,5"), base + 15_500);
  assert.equal(parseIso("2026-11-01T14:30:00+02:00"), base, "an offset is taken off");
  assert.equal(parseIso("2026-11-01T10:30:00-0200"), base);
  assert.equal(parseIso('"2026-11-01 12:30"'), base, "quotes round it");
  for (const bad of ["", "2026-13-01", "2026-11-32", "2026-11-01X12:30", "2026-11-01 25:00", "2026-11-01 12:61", "11/01/2026", "2026-11-01T12:30:15.Z", "2026-11-01T12:30+9"]) assert.equal(parseIso(bad), null, bad);
});

test("the separator is the one the header has most of; quotes hold a separator; a byte-order mark is ignored", () => {
  const semi = parse("\uFEFFtimestamp;open;high;low;close\n1793491200;1;3;1;2\n1793491260;2;4;2;3");
  assert.deepEqual(semi.columns, { time: "timestamp", open: "open", high: "high", low: "low", close: "close" });
  assert.deepEqual(semi.bars.c, [2, 3]);
  const tab = parse("t\to\th\tl\tc\n1793491200\t1\t3\t1\t2\n1793491260\t2\t4\t2\t3");
  assert.equal(tab.bars.t.length, 2);
  const bar = parse('"time","open","high","low","close"\n"1793491200","1","3","1","2"\n"1793491260","2","4","2","3"');
  assert.deepEqual(bar.bars.o, [1, 2], "quotes round every cell");
  // a quoted cell holds the separator, and a doubled quote is one quote
  const quoted = parse('time,note,close\n1793491200,"a, b",5\n1793491260,"say ""hi""",6');
  assert.deepEqual(quoted.bars.c, [5, 6]);
  assert.equal(quoted.skipped, 0);
});

test("the names a column may have, in any case and with any punctuation; the first column of a role wins", () => {
  const out = parse("Open_Time,O,H,L,Price,Vol,Taker Buy Volume,Sell-Volume,Open Interest,Funding Rate,close\n1793491200,1,3,1,2,10,6,4,100,0.0001,9\n1793491260,2,4,2,3,11,7,4,101,0.0002,9");
  assert.deepEqual(out.columns, { time: "Open_Time", open: "O", high: "H", low: "L", close: "Price", volume: "Vol", buy_volume: "Taker Buy Volume", sell_volume: "Sell-Volume", oi: "Open Interest", funding: "Funding Rate" });
  assert.deepEqual(out.bars.c, [2, 3], "the price, not the later close column");
  assert.deepEqual([out.bars.v, out.bars.buy, out.bars.sell, out.bars.oi, out.bars.funding].map((a) => a.length), [2, 2, 2, 2, 2]);
});

test("a file with a price alone gets open, high and low from it, and the columns say so", () => {
  const out = parse("ts,price\n1793491200,100\n1793491260,101\n1793491320,102");
  assert.deepEqual(out.bars.o, [100, 101, 102]);
  assert.deepEqual(out.bars.h, out.bars.c);
  assert.deepEqual(out.columns, { time: "ts", close: "price", open: "(price)", high: "(price)", low: "(price)" });
  assert.deepEqual([out.bars.v.length, out.bars.buy.length, out.bars.oi.length], [0, 0, 0], "what the file lacks is empty");
});

test("rows that are no bar are skipped and counted: no time, no price, a price of zero, a high under the low; a time given twice keeps its last row; bars come out in time order", () => {
  const out = parse(["time,open,high,low,close", "1793491320,3,3,3,3", "1793491200,1,2,1,1.5", "oops,1,2,1,1", "1793491260,0,2,1,1", "1793491260,2,2,2,2", "1793491380,2,1,3,2", "1793491200,9,9,9,9", "1793491440,"].join("\n"));
  assert.deepEqual(out.bars.t, [1_793_491_200_000, 1_793_491_260_000, 1_793_491_320_000]);
  assert.deepEqual(out.bars.c, [9, 2, 3], "the second row of a time replaces the first");
  // no time (oops), a zero open (the bar at 260 comes in again later), a high under the low, an empty price, the replaced row
  assert.equal(out.skipped, 5);
});

test("the desk's words for a file it cannot read", () => {
  assert.equal(failure(""), "the file is empty");
  assert.equal(failure("\n  \n"), "the file is empty");
  assert.equal(failure("a,b\n1,2"), "no time column: name one time, timestamp, date, datetime, open_time, t or ts (the columns are: a, b)");
  assert.equal(failure("time,volume\n1,2"), "no close column: name one close, c or price (the columns are: time, volume)");
  assert.equal(failure("time,open,high,close\n1,2,3,4"), "open, high and low come together (or none of them, with close alone)");
  assert.equal(failure("time,close\n1793491200,100"), "fewer than two bars could be read from the file");
  assert.throws(() => parseCsv(new Uint8Array([0xff, 0xfe, 0x41])), /^Error: the file is not UTF-8 text$/);
  const many = ["time,close", ...Array.from({ length: 200_002 }, (_, i) => `${1_793_491_200 + i},1`)].join("\n");
  assert.equal(failure(many), "more than 200000 bars: cut the file to the part you test");
});

test("the formats: csv or parquet by name or by what the request says, in the desk's words", () => {
  assert.equal(formatOf("csv", "x"), "csv");
  assert.equal(formatOf("TXT", "x"), "csv");
  assert.equal(formatOf("pq", "x"), "parquet");
  assert.equal(formatOf(null, "bars.CSV"), "csv");
  assert.equal(formatOf("", "bars.parquet"), "parquet");
  assert.throws(() => formatOf("xlsx", "x"), /^Error: a file is csv or parquet, not "xlsx"$/);
  assert.throws(() => formatOf(null, "bars"), /^Error: say format=csv or format=parquet \(the file name has neither ending\)$/);
});

test("the registry: newest first, a name without its folder, the limits, and a file that is not there", () => {
  let now = 1_795_800_000_000;
  const imports = new SimImports(() => (now += 1000), () => 7);
  const csv = bytes("time,close\n1793491200,1\n1793491260,2\n1793491320,3");
  const a = imports.import("C:\\data\\a.csv", "csv", csv);
  const b = imports.import("/home/me/b.csv", null, csv);
  assert.deepEqual([a.name, b.name], ["a.csv", "b.csv"]);
  assert.deepEqual(imports.list().datasets.map((d) => d.id), [b.id, a.id], "the newest first");
  assert.notEqual(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]+-[0-9a-f]{6}$/);
  assert.deepEqual([a.bars, a.interval_ms, a.first_ms, a.last_ms, a.skipped_rows, a.has_volume, a.has_flow], [3, 60_000, 1_793_491_200_000, 1_793_491_320_000, 0, false, false]);
  assert.equal(imports.import("   ", "csv", csv).name, "imported", "a name with nothing in it");
  assert.equal(imports.load(a.id).bars.c.length, 3);
  assert.deepEqual(imports.remove(a.id).map((d) => d.name).sort(), ["b.csv", "imported"]);
  assert.throws(() => imports.load(a.id), /^Error: there is no such imported file$/);
  assert.throws(() => imports.remove(a.id), /^Error: there is no such imported file$/);
  assert.throws(() => imports.import("p.parquet", "parquet", csv), /^Error: Parquet files are read by the desk, not in the browser sandbox$/);
  assert.throws(() => imports.import("big.csv", "csv", { length: 64 * 1024 * 1024 + 1 }), /^Error: the file is larger than 64 MiB$/);
  for (let i = 0; i < 30; i += 1) imports.import(`f${i}.csv`, "csv", csv);
  assert.equal(imports.list().datasets.length, 32);
  assert.throws(() => imports.import("one-more.csv", "csv", csv), /^Error: 32 imported files are kept at most: remove one first$/);
});
