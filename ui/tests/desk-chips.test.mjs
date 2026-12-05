// What the top bar says about the recorder and the reference feeds, and how the order book card
// writes a reference quote (src/recording.ts). Pure functions: no DOM, no React.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REF_BADGE, REF_BADGE_REST, REF_BADGE_SHORT, REF_BADGE_TITLE, mib, quoteLine, recordingChip, referenceOn } from "../src/recording.ts";

const MIB = 1024 * 1024;
const FIRST = new Date(2026, 10, 29, 9, 41, 0).getTime();

const rec = (extra = {}) => ({ on: true, dir: "C:\\Users\\me\\.kerf\\recording\\mainnet", written: 48_211, dropped: 0, bytes: 12.3 * MIB, ring_bytes: 64 * MIB, segments: 4, first_ms: FIRST, error: null, ...extra });

test("the chip of a recorder that writes: used and ring size in MiB", () => {
  const chip = recordingChip(rec());
  assert.equal(chip.label, "REC 12.3/64 MiB");
  assert.equal(chip.short, "REC");
  assert.equal(chip.tone, "ok");
  assert.equal(mib(12.3 * MIB), "12.3");
  assert.equal(mib(0), "0.0");
  assert.equal(recordingChip(rec({ bytes: 0 })).label, "REC 0.0/64 MiB");
  assert.equal(recordingChip(rec({ ring_bytes: 64.5 * MIB })).label, "REC 12.3/64.5 MiB");
});

test("the tooltip: since when, how many records, how many dropped, the folder", () => {
  const lines = recordingChip(rec()).title.split("\n");
  assert.equal(lines[0], "Recording the followed markets since 2026-11-29 09:41");
  assert.equal(lines[1], "48,211 records written · 0 dropped · 4 segments");
  assert.match(lines[2], /^12\.3 of 64 MiB used/);
  assert.equal(lines[lines.length - 1], "Folder: C:\\Users\\me\\.kerf\\recording\\mainnet");
  assert.equal(lines.length, 4);
  assert.match(recordingChip(rec({ segments: 1 })).title, /1 segment$/m);
  assert.match(recordingChip(rec({ first_ms: null })).title, /nothing written yet/);
});

test("dropped records make the chip stand out and say the recording has gaps", () => {
  const chip = recordingChip(rec({ dropped: 12 }));
  assert.equal(chip.tone, "warn");
  assert.equal(chip.short, "REC !");
  assert.equal(chip.label, "REC 12.3/64 MiB");
  assert.match(chip.title, /12 dropped/);
  assert.match(chip.title, /gaps/);
});

test("an error stands out more than dropped records, and carries its words", () => {
  const chip = recordingChip(rec({ dropped: 3, error: "disk full" }));
  assert.equal(chip.tone, "error");
  assert.equal(chip.short, "REC !");
  assert.match(chip.title, /Error: disk full/);
});

test("a recorder that is off says nothing, unless it is off because it failed", () => {
  assert.equal(recordingChip(undefined), null);
  assert.equal(recordingChip(null), null);
  assert.equal(recordingChip(rec({ on: false })), null);
  assert.equal(recordingChip(rec({ on: false, error: null, dropped: 4 })), null);
  const failed = recordingChip(rec({ on: false, written: 0, bytes: 0, first_ms: null, error: "the market data recording is off: access denied" }));
  assert.equal(failed.label, "REC off");
  assert.equal(failed.short, "REC off");
  assert.equal(failed.tone, "error");
  assert.match(failed.title, /^The market data recording is off/);
  assert.match(failed.title, /access denied/);
});

test("the reference feeds are on when the hello or the state says so", () => {
  assert.equal(referenceOn({ reference_feeds: true }, undefined), true);
  assert.equal(referenceOn({ reference_feeds: false }, { allowed: true, quotes: [] }), true);
  assert.equal(referenceOn(undefined, { allowed: true, quotes: [] }), true);
  assert.equal(referenceOn({ reference_feeds: false }, { allowed: false }), false);
  assert.equal(referenceOn({}, undefined), false);
  assert.equal(referenceOn(null, null), false);
  assert.equal(referenceOn(undefined, undefined), false);
});

test("the badge: its words, in full and in the short form a narrow header keeps", () => {
  assert.equal(REF_BADGE, "REF-FEEDS: ON (READ-ONLY)");
  assert.equal(REF_BADGE_SHORT + REF_BADGE_REST, REF_BADGE);
  assert.match(REF_BADGE_TITLE, /Binance and Coinbase public market data, no key, no order/);
  assert.match(REF_BADGE_TITLE, /Hyperliquid allow-list is unchanged/);
});

const quote = (extra = {}) => ({ venue: "Binance", symbol: "BTCUSDT", bid: 97_123.4, ask: 97_123.6, mid: 97_123.5, basis_bps: 1.24, age_ms: 120, stale: false, ...extra });

test("a quote line: venue, symbol, mid, the basis in bps and the age", () => {
  const line = quoteLine(quote(), "BTC");
  assert.equal(line.venue, "Binance");
  assert.equal(line.symbol, "BTCUSDT");
  // the row rounds to about five figures, the tooltip keeps the venue's digits
  assert.equal(line.mid, "97,124");
  assert.equal(line.basis, "+1.2 bps");
  assert.equal(line.age, "120 ms");
  assert.equal(line.stale, false);
  assert.match(line.title, /Binance BTCUSDT: bid 97,123.4 · ask 97,123.6 · mid 97,123.5/);
  assert.match(line.title, /BTC on Hyperliquid is \+1\.2 bps against this venue's mid/);
  assert.match(line.title, /Quote 120 ms old\./);
  assert.match(line.title, /Read-only public market data/);
  assert.equal(quoteLine(quote({ basis_bps: -3.456 }), "BTC").basis, "-3.5 bps");
});

test("a stale quote is marked, with how old it is", () => {
  const line = quoteLine(quote({ stale: true, age_ms: 14_000 }), "BTC");
  assert.equal(line.stale, true);
  assert.equal(line.age, "14s");
  assert.match(line.title, /Stale: the last quote is 14s old\./);
  assert.equal(quoteLine(quote({ age_ms: 2500 }), "BTC").age, "3s");
});

test("a venue that has not sent a quote yet: dashes, stale, and the reason", () => {
  const line = quoteLine(quote({ bid: null, ask: null, mid: null, basis_bps: null, age_ms: null, stale: true }), "ETH");
  assert.equal(line.mid, "—");
  assert.equal(line.basis, "—");
  assert.equal(line.age, "no quote yet");
  assert.equal(line.stale, true);
  assert.match(line.title, /No quote from this venue yet\./);
  assert.match(line.title, /No basis yet/);
  // a mid without the basis (the market's own mid is missing)
  const half = quoteLine(quote({ basis_bps: null }), "ETH");
  assert.equal(half.basis, "—");
  assert.equal(half.mid, "97,124");
  assert.equal(half.stale, false);
});

test("what a feed reported stands in for the basis until it quotes", () => {
  const never = { bid: null, ask: null, mid: null, basis_bps: null, age_ms: null, stale: true };
  const absent = quoteLine(quote({ ...never, state: "absent", reason: "no quote for 20 s: HYPEUSDT is not listed on Binance" }), "HYPE");
  assert.equal(absent.basis, "not listed");
  assert.equal(absent.mid, "—");
  assert.match(absent.title, /Binance: no quote for 20 s: HYPEUSDT is not listed on Binance/);
  assert.equal(quoteLine(quote({ ...never, state: "blocked", reason: "HTTP 451" }), "BTC").basis, "region blocked");
  assert.equal(quoteLine(quote({ ...never, state: "down", reason: "reset - retrying in 4 s" }), "BTC").basis, "reconnecting");
  assert.equal(quoteLine(quote({ ...never, state: "connecting" }), "BTC").basis, "connecting");
  // an old quote of a feed that dropped keeps showing, greyed
  const old = quoteLine(quote({ stale: true, age_ms: 14_000, state: "down", reason: "reset" }), "BTC");
  assert.equal(old.basis, "+1.2 bps");
  assert.equal(old.stale, true);
  // a live feed names the host it reads
  assert.match(quoteLine(quote({ state: "live", host: "data-stream.binance.vision" }), "BTC").title, /Connected to data-stream\.binance\.vision\./);
});
