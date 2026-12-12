// v1.2.3, the size of the market data recording (src/recording.ts): the words of the sizes, the disk rule the core and the page share
// (recorder_size.rs), what a size holds in days from the measured rate, the hint, the history a smaller ring drops, and the REC chip at
// gigabyte sizes. Without a browser. The control on screen is in v123-record-size-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REC_BUSY_MARKET_DAY_BYTES, REC_CHOICES, daysOf, diskRefusal, historyWords, marginBytes, recordingChip, shrinkSentence, sizeHint, sizeOptions, sizeWords } from "../src/recording.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

test("the sizes Setup offers are 64 MiB and 1, 2, 5, 10 and 20 GiB, and say so in those words", () => {
  assert.deepEqual(REC_CHOICES, [64 * MIB, GIB, 2 * GIB, 5 * GIB, 10 * GIB, 20 * GIB]);
  assert.deepEqual(REC_CHOICES.map(sizeWords), ["64 MiB", "1 GiB", "2 GiB", "5 GiB", "10 GiB", "20 GiB"]);
  assert.equal(sizeWords(GIB + GIB / 2), "1.5 GiB");
  assert.equal(sizeWords(512 * MIB), "512 MiB");
  assert.equal(sizeWords(0), "0 MiB");
  assert.equal(sizeWords(NaN), "0 MiB");
  assert.equal(sizeWords(-5), "0 MiB");
});

test("the disk is checked as the core checks it: what the ring may still take, and 2 GiB (or a twentieth of the ring) kept free", () => {
  assert.equal(marginBytes(64 * MIB), 2 * GIB);
  assert.equal(marginBytes(20 * GIB), 2 * GIB);
  assert.equal(marginBytes(100 * GIB), 5 * GIB, "a twentieth, when that is more than 2 GiB");
  // the same cases the Rust test of recorder_size.rs pins
  assert.equal(diskRefusal(20 * GIB, 0, 21 * GIB), "20 GiB needs up to 20 GiB more disk space and this drive has 21 GiB free; KERF keeps 2 GiB free.");
  assert.equal(diskRefusal(20 * GIB, 15 * GIB, 8 * GIB), null, "what the ring holds already is not asked of the disk again");
  assert.equal(diskRefusal(20 * GIB, 0, null), null, "no reading of the disk: no refusal");
  assert.equal(diskRefusal(20 * GIB, 0, undefined), null);
  assert.equal(diskRefusal(2 * GIB, 0, 4 * GIB), null, "exactly the size and the margin is enough");
  assert.notEqual(diskRefusal(2 * GIB, 0, 4 * GIB - 1), null, "a byte less is not");
});

test("each size says what it refuses with: a drive with 8 GiB free holds up to 5 GiB and not 10", () => {
  const options = sizeOptions({ bytes: 0, free_bytes: 8 * GIB });
  assert.deepEqual(options.map((o) => [o.label, o.refused === null]), [["64 MiB", true], ["1 GiB", true], ["2 GiB", true], ["5 GiB", true], ["10 GiB", false], ["20 GiB", false]]);
  assert.match(options[4].refused, /^10 GiB needs up to 10 GiB more disk space and this drive has 8 GiB free; KERF keeps 2 GiB free\.$/);
  // the sizes the core offers win over the page's own, and none is refused without a reading of the disk
  assert.deepEqual(sizeOptions({ bytes: 0, choices: [GIB, 3 * GIB], free_bytes: null }).map((o) => [o.label, o.refused]), [["1 GiB", null], ["3 GiB", null]]);
  assert.equal(sizeOptions(null).length, 6);
});

test("the days a size holds come from the measured rate of one busy market, and the hint says it with its number", () => {
  assert.equal(REC_BUSY_MARKET_DAY_BYTES, 106_000_000, "BTC in the week to 2026-12-09");
  assert.ok(Math.abs(daysOf(2 * GIB) - 20.26) < 0.05);
  assert.ok(Math.abs(daysOf(2 * GIB, REC_BUSY_MARKET_DAY_BYTES, 5) - 4.05) < 0.05);
  assert.equal(sizeHint(2 * GIB), "2 GiB holds about 20 days of one busy market such as BTC (about 101 MiB a day), or 4.1 days of five.");
  assert.equal(sizeHint(64 * MIB), "64 MiB holds about 15 hours of one busy market such as BTC (about 101 MiB a day), or 3 hours of five.");
  assert.equal(sizeHint(20 * GIB), "20 GiB holds about 203 days of one busy market such as BTC (about 101 MiB a day), or 41 days of five.");
  // a rate the core reports instead
  assert.match(sizeHint(GIB, 50_000_000), /^1 GiB holds about 21 days of one busy market such as BTC \(about 48 MiB a day\)/);
});

test("a smaller ring says what it drops, from when to when, and what stays", () => {
  const day = 86_400_000;
  const first = Date.UTC(2026, 11, 1, 12, 0);
  const shrink = { drops_bytes: 3 * GIB + GIB / 10, drops_segments: 200, keeps_bytes: GIB, first_ms: first, keeps_from_ms: first + 5 * day };
  assert.match(historyWords(shrink), /^from \d{4}-\d\d-\d\d \d\d:\d\d to \d{4}-\d\d-\d\d \d\d:\d\d \(about 5 days\)$/);
  const words = shrinkSentence(shrink, GIB);
  assert.match(words, /^The oldest 3\.1 GiB of the recording go: the history from .* \(about 5 days\)\. The newest 1 GiB stay\. This cannot be undone\.$/);
  assert.equal(historyWords({ first_ms: null, keeps_from_ms: null }), "", "no times, no claim");
  assert.equal(historyWords({ first_ms: first, keeps_from_ms: first }), "");
  assert.match(shrinkSentence({ ...shrink, first_ms: null }, GIB), /^The oldest 3\.1 GiB of the recording go\. The newest 1 GiB stay\./);
  // a day or less is hours
  assert.match(historyWords({ first_ms: first, keeps_from_ms: first + 6 * 3_600_000 }), /\(about 6 hours\)$/);
});

test("the REC chip keeps its MiB below a gibibyte and says GiB from there", () => {
  const rec = (bytes, ring) => ({ on: true, dir: "d", written: 9, dropped: 0, bytes, ring_bytes: ring, segments: 3, first_ms: 1_700_000_000_000, error: null });
  assert.equal(recordingChip(rec(12.3 * MIB, 64 * MIB)).label, "REC 12.3/64 MiB", "as it always was");
  assert.equal(recordingChip(rec(900 * MIB, 512 * MIB)).label, "REC 900.0/512 MiB");
  const big = recordingChip(rec(1.4 * GIB, 2 * GIB));
  assert.equal(big.label, "REC 1.4/2 GiB");
  assert.match(big.title, /1\.4 GiB of 2 GiB used: the oldest segment goes when the ring is full/);
  assert.match(recordingChip(rec(12.3 * MIB, 64 * MIB)).title, /12\.3 of 64 MiB used/);
});
