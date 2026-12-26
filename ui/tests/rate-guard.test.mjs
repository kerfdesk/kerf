// The header's words about the exchange's two limits (the wallet's quota and the IP's HTTP 429), the panic reserve,
// the STALE_FEED hold and the check of CANCEL ALL against the exchange.
import assert from "node:assert/strict";
import { test } from "node:test";
import { killCheckChip, rateChip, staleFeedChip } from "../src/rateGuard.ts";

const guard = (over = {}) => ({
  state: "ok",
  sent: 12,
  actions: 52,
  denied: 0,
  rate_limited: 0,
  backoff_ms_left: 0,
  tokens: 30,
  budget_left: 10_504,
  reserve: 1_576,
  slowed: false,
  paused: false,
  wallet_quota: { level: "ok", left: 10_504, used: 435, cap: 10_939, cum_vlm: 939.72, reserve: 1_576, hits: 0, last_ms: null },
  ip_429: { level: "ok", on_orders: 0, on_reads: 0, hits: 0, last_ms: null, backoff_ms_left: 0 },
  ...over,
});

test("within limits the chip counts requests and its tooltip tells requests from actions and names both limits", () => {
  const chip = rateChip(guard());
  assert.equal(chip.label, "act 12");
  assert.equal(chip.tone, "plain");
  assert.equal(chip.warning, false);
  assert.match(chip.title, /12 requests \(52 actions/);
  assert.match(chip.title, /Wallet quota: 10,504 left \(435 of 10,939 used\), 1,576 kept for the kill switch, 0 refusals\./);
  assert.match(chip.title, /Network \/ IP: 0 HTTP 429 on orders, 0 on reads\./);
});

test("the wallet's quota: slowed when low, paused at the panic reserve, out when the exchange refuses", () => {
  const low = rateChip(guard({ state: "budget-low", slowed: true }));
  assert.equal(low.label, "quota low");
  assert.equal(low.tone, "warn");
  assert.match(low.title, /slowed to one action every 5 s/);
  assert.match(low.title, /Wallet quota \(userRateLimit\)/);
  const reserve = rateChip(guard({ state: "budget-reserve", paused: true }));
  assert.equal(reserve.label, "quota: reserve");
  assert.equal(reserve.tone, "alarm");
  assert.match(reserve.title, /panic reserve \(1,576 actions\), kept for CANCEL ALL, FLATTEN ALL and Anti-Snipe/);
  assert.match(reserve.title, /Smart Maker, ladders and the copier are paused/);
  const out = rateChip(guard({ state: "budget-exhausted", wallet_quota: { ...guard().wallet_quota, level: "paused", left: 0, hits: 1 } }));
  assert.equal(out.label, "quota out");
  assert.match(out.title, /1 refusal\./);
  assert.match(out.title, /Cancels go out at once/);
  for (const chip of [low, reserve, out]) assert.doesNotMatch(chip.label, /429/, "a quota is never called a 429");
});

test("the IP's limit is its own state: a push-back on orders, a warning when only reads met a 429", () => {
  const backoff = rateChip(guard({ state: "backoff", backoff_ms_left: 3_400, ip_429: { level: "paused", on_orders: 2, on_reads: 1, hits: 3, last_ms: 1, backoff_ms_left: 3_400 } }));
  assert.equal(backoff.label, "IP 429 · wait 4s");
  assert.equal(backoff.short, "429 4s");
  assert.equal(backoff.tone, "alarm");
  assert.match(backoff.title, /Network \/ IP limit/);
  assert.match(backoff.title, /another tenant/);
  assert.match(backoff.title, /2 HTTP 429 on orders, 1 on reads/);
  const reads = rateChip(guard({ ip_429: { level: "warned", on_orders: 0, on_reads: 4, hits: 4, last_ms: 1, backoff_ms_left: 0 } }));
  assert.equal(reads.label, "IP 429 x4");
  assert.equal(reads.tone, "warn");
  assert.match(reads.title, /Orders are not held/);
  assert.doesNotMatch(backoff.title + reads.label, /quota (low|out)/);
});

test("a state from a core without the new fields still reads", () => {
  const old = rateChip({ state: "budget-low", sent: 5, denied: 1, rate_limited: 2, backoff_ms_left: 0, tokens: 3, budget_left: 1_500 });
  assert.equal(old.label, "quota low");
  assert.match(old.title, /Address budget left: 1,500 requests\./);
  assert.match(old.title, /2 rate-limit answers from Hyperliquid\./);
});

test("STALE_FEED is shown only while the watchdog holds, and says what the engines wait for", () => {
  assert.equal(staleFeedChip(null), null);
  assert.equal(staleFeedChip({ state: "ok", held_ms: null, waiting_for: null, trips: 2, last_trip_ms: 1, last_recovery_ms: 900 }), null);
  const both = staleFeedChip({ state: "STALE_FEED", held_ms: 6_200, waiting_for: ["open orders", "account"], trips: 1, last_trip_ms: 1, last_recovery_ms: null });
  assert.equal(both.label, "Stale feed");
  assert.equal(both.tone, "alarm");
  assert.match(both.title, /^Prices paused for 6 s and KERF reconnected\. Your bots and tools wait/);
  assert.match(both.title, /Code: STALE_FEED\.$/, "the code stays in the details");
  assert.match(both.title, /until open orders and account have been read again\./);
  const one = staleFeedChip({ state: "STALE_FEED", held_ms: 900, waiting_for: ["account"], trips: 1, last_trip_ms: 1, last_recovery_ms: null });
  assert.match(one.title, /until account has been read again\./);
});

test("the check of the kill switch: verifying, sweeping, silent when clean, loud when something is left", () => {
  const panic = (verify) => ({ epoch: 3, last: "CANCEL ALL", last_ms: 1_000, dropped: 0, verify });
  assert.equal(killCheckChip(null, 0), null);
  assert.equal(killCheckChip(panic(null), 0), null);
  const checking = killCheckChip(panic({ state: "checking", reason: "CANCEL ALL", started_ms: 1_000, rounds: 0, canceled: 0 }), 1_200);
  assert.equal(checking.label, "Cancel all: verifying");
  assert.equal(checking.tone, "warn");
  const sweeping = killCheckChip(panic({ state: "retrying", reason: "FLATTEN ALL", started_ms: 1_000, rounds: 1, canceled: 2 }), 2_000);
  assert.equal(sweeping.label, "Flatten all: sweeping");
  assert.match(sweeping.title, /canceled 2 orders that survived it/);
  const clean = { state: "clean", reason: "CANCEL ALL", started_ms: 1_000, rounds: 2, canceled: 1, left: 0, took_ms: 1_650 };
  assert.equal(killCheckChip(panic(clean), 5_000), null, "a clean check is no warning: the log says it, the header does not change");
  const left = killCheckChip(panic({ state: "leftovers", reason: "CANCEL ALL", started_ms: 1_000, rounds: 6, canceled: 5, left: 2, took_ms: 6_000 }), 60_000);
  assert.equal(left.label, "Cancel all: 2 left");
  assert.equal(left.tone, "alarm");
  assert.match(left.title, /Cancel them by hand/);
  const blind = killCheckChip(panic({ state: "unverified", reason: "CANCEL ALL", started_ms: 1_000, rounds: 0, canceled: 0, left: 0, took_ms: 9_000 }), 600_000);
  assert.equal(blind.label, "Cancel all: unverified");
  assert.equal(blind.tone, "alarm");
});

// v1.2.0: the core says what this IP address spent of Hyperliquid's 1200 of REST weight a minute, and what on; the chip's hint repeats it
test("the hint says the IP address's REST weight of the last minute and what most of it went to", () => {
  const ip = { level: "ok", on_orders: 0, on_reads: 0, hits: 0, last_ms: null, backoff_ms_left: 0 };
  const by_kind = [
    { kind: "frontendOpenOrders", weight: 220, requests: 11 },
    { kind: "metaAndAssetCtxs", weight: 220, requests: 11 },
    { kind: "userRole", weight: 120, requests: 2 },
    { kind: "userFees", weight: 40, requests: 2 },
  ];
  const chip = rateChip(guard({ ip_429: { ...ip, weight_60s: 1773, weight_cap: 1200, by_kind } }));
  assert.ok(chip.title.includes("Network / IP: 0 HTTP 429 on orders, 0 on reads. REST weight 1,773 of 1,200 in the last minute (most of it: frontendOpenOrders 220, metaAndAssetCtxs 220, userRole 120)."), chip.title);
  assert.equal(chip.tone, "plain", "the weight is a figure, not a warning of its own: a 429 is");
  // no kinds (nothing sent in the minute), and a core that does not say the weight at all
  const idle = rateChip(guard({ ip_429: { ...ip, weight_60s: 0, weight_cap: 1200, by_kind: [] } })).title;
  assert.ok(idle.includes("on reads. REST weight 0 of 1,200 in the last minute. Within limits."), idle);
  assert.doesNotMatch(rateChip(guard({ ip_429: ip })).title, /REST weight/);
});
