// The Perp Pulse card's own logic: how a venue's row and the aggregate read. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PULSE_OFF_TEXT, aggregateLines, aprText, basisText, fundingText, fundingTitle, nextText, priceText, pulseMode, shareText, stateTitle, stateTone, usdText } from "../src/pulse.ts";

const venue = (patch = {}) => ({ venue: "Binance", symbol: "BTCUSDT", kind: "perp", mid: 64_000, mark: 64_001, basis_bps: 0.8, funding_1h_bps: 0.125, funding_interval_h: 8, next_funding_ms: 1_000_000 + 2 * 3_600_000, oi_usd: 2e9, volume_24h_usd: 5.4e9, state: "live", reason: null, host: "fstream.binance.com", age_ms: 60, ...patch });

test("the card has three states: no view, the flag missing, and the venues", () => {
  assert.equal(pulseMode(undefined), "unknown");
  assert.equal(pulseMode({ allowed: false }), "off");
  assert.equal(pulseMode({ allowed: true, coin: "BTC", venues: [], aggregate: {}, none_reason: null, note: "" }), "on");
  assert.equal(PULSE_OFF_TEXT, "Turn on Enable Read-Only Market Feeds in Setup, Feeds & MCP to compare Binance, Bybit, OKX and Coinbase");
});

test("numbers read the way a trader writes them: signs, units and the yearly rate on hover", () => {
  assert.equal(fundingText(0.125), "+0.125");
  assert.equal(fundingText(-0.4), "-0.400");
  assert.equal(fundingText(2.5), "+2.50");
  assert.equal(fundingText(12.34), "+12.3");
  assert.equal(fundingText(null), "-");
  assert.equal(aprText(0.125), "+10.95% a year");
  assert.equal(aprText(-0.0125), "-1.10% a year");
  assert.equal(aprText(null), "");
  assert.equal(basisText(0.84), "+0.8");
  assert.equal(basisText(-1.26), "-1.3");
  assert.equal(basisText(0), "0.0");
  assert.equal(basisText(null), "-");
  // a value that rounds to zero is zero: never "-0.0"
  assert.equal(basisText(-0.04), "0.0");
  assert.equal(basisText(0.04), "0.0");
  assert.equal(fundingText(-0.0004), "0.000");
  assert.equal(aprText(-0.00001), "0.00% a year");
  assert.equal(usdText(1_234_000_000), "$1.23B");
  assert.equal(usdText(340_000_000), "$340M");
  assert.equal(usdText(5_400_000), "$5.4M");
  assert.equal(usdText(12_300), "$12k");
  assert.equal(usdText(null), "-");
  assert.equal(shareText(0.3141), "31%");
  assert.equal(shareText(null), "-");
  assert.equal(priceText(64_123.456), "64,123.5");
  assert.equal(priceText(31.5), "31.50");
  assert.equal(priceText(3.5), "3.500");
  assert.equal(priceText(0.012345), "0.01235");
  assert.equal(priceText(null), "-");
  assert.equal(nextText(42 * 60_000), "42 min");
  assert.equal(nextText(3 * 3_600_000 + 5 * 60_000), "3 h 5 min");
});

test("a venue without a quote says why on hover; the state's tone says whether to trust the row", () => {
  assert.equal(stateTone("live"), "ok");
  assert.equal(stateTone("connecting"), "warn");
  assert.equal(stateTone("stale"), "warn");
  for (const gone of ["absent", "blocked", "down"]) assert.equal(stateTone(gone), "off");
  assert.equal(stateTitle(venue()), "Binance BTCUSDT: a live quote, 60 ms old\nhost: fstream.binance.com");
  assert.equal(stateTitle(venue({ state: "blocked", reason: "the venue refuses this region", host: null, age_ms: null })), "Binance: blocked - the venue refuses this region");
  assert.equal(stateTitle(venue({ venue: "Coinbase", state: "absent", reason: "Coinbase lists no HYPE-USD market", host: null })), "Coinbase: absent - Coinbase lists no HYPE-USD market");
  assert.equal(fundingTitle(venue(), 1_000_000), "+10.95% a year · settled every 8 h; shown as bps per hour; next in 2 h 0 min");
  assert.equal(fundingTitle(venue({ kind: "spot", funding_1h_bps: null }), 0), "a spot market has no funding");
  assert.equal(fundingTitle(venue({ funding_1h_bps: null }), 0), "no funding read yet");
});

test("the aggregate is five lines, each with a value and its hover, and a missing number is a dash", () => {
  const lines = aggregateLines({ mid_median: 64_000, hl_premium_bps: 0.6, funding_1h_bps_weighted: 0.1, hl_funding_minus_others_bps: 0.025, oi_total_usd: 4.2e9, hl_oi_share: 0.31, venues_live: 5 });
  assert.deepEqual(lines.map((l) => [l.id, l.value]), [["premium", "+0.6 bps"], ["funding", "+0.025 bps/h"], ["oi", "$4.20B"], ["share", "31%"], ["live", "5"]]);
  assert.match(lines[0].title, /median of the live venues \(64,000\.0\)\. Positive: Hyperliquid is richer\./);
  assert.match(lines[1].title, /weighted by their open interest \(\+0\.100 bps\/h\)\. \+2\.19% a year$/);
  const none = aggregateLines({ mid_median: null, hl_premium_bps: null, funding_1h_bps_weighted: null, hl_funding_minus_others_bps: null, oi_total_usd: null, hl_oi_share: null, venues_live: 0 });
  assert.deepEqual(none.map((l) => l.value), ["-", "-", "-", "-", "0"]);
});
