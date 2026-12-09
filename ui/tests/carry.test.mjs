import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CARRY_PREVIEW_MAX_AGE_MS,
  aprText,
  breakevenText,
  carryBlocked,
  carryCells,
  carryLinks,
  carryNetAprPct,
  carryPreviewBody,
  carryStartBody,
  costText,
  defaultGuards,
  flattenBody,
  GUARD_SUSTAIN_DEFAULT_MIN,
  GUARD_SUSTAIN_WARN_MIN,
  guardSustainWarning,
  holdsCarry,
  isSpot,
  marketName,
  nameOf,
  previewFresh,
  previewProblem,
  previewText,
  sellableSize,
  signedText,
  spotAvailable,
  spotFree,
  spotPctSize,
  spotSellProblem,
  spotTokens,
  spreadLegOptions,
  spreadLegProblem,
  sustainText,
  guardChipText,
} from "../src/carry.ts";
import { fmtTick, fmtTickPx, pxDecimals } from "../src/format.ts";

const market = (extra = {}) => ({
  coin: "@107",
  dex: "spot",
  hip3: false,
  asset_id: 10107,
  sz_decimals: 2,
  max_leverage: 1,
  growth_mode: false,
  only_isolated: false,
  margin_mode: null,
  isolated_only: false,
  oi_cap_usd: null,
  taker_bps: 7,
  maker_bps: 4,
  builder_bps: 0.5,
  mark: 60.54,
  oracle: 0,
  prev_day: 59.1,
  volume: 12_000_000,
  funding: 0,
  kind: "spot",
  name: "HYPE/USDC",
  base: "HYPE",
  quote: "USDC",
  px_max_decimals: 8,
  carry_perp: "HYPE",
  ...extra,
});

const perp = (coin, extra = {}) => market({ coin, dex: "", asset_id: 1, sz_decimals: 3, max_leverage: 20, oracle: 60.5, funding: 0.0000125, kind: "perp", name: coin, base: null, quote: null, px_max_decimals: 6, carry_perp: null, ...extra });

const wallet = () => ({
  usdc: { total: 2500, hold: 100, available: 2400 },
  holdings: [
    { token: "HYPE", market: "@107", name: "HYPE/USDC", total: 12.3456, hold: 0, available: 12.3456, value_usd: 747.4 },
    { token: "UBTC", market: null, name: "UBTC", total: 0.01, hold: 0.002, available: 0.008, value_usd: 600 },
  ],
});

const row = (extra = {}) => ({
  spot: "@107",
  perp: "HYPE",
  name: "HYPE/USDC",
  base: "HYPE",
  spot_mid: 60.54,
  perp_mid: 60.565,
  basis_bps: 4.13,
  funding_apr_pct: 10.94,
  funding_avg_apr_pct: 8.06,
  entry_cost_bps: 6.24,
  round_trip_cost_bps: 13.12,
  breakeven_hours: 104.8,
  spot_volume_usd: 12_400_000,
  perp_volume_usd: 310_000_000,
  ...extra,
});

const preview = (extra = {}) => ({
  base_sz: "16.52",
  spot_usd: 1000.12,
  perp_margin_usd: 100.01,
  leverage: 10,
  account_mode: "standard",
  spot_usdc_available: 2500,
  perps_available: 800.5,
  funds_ok: true,
  reason: null,
  basis_bps: 4.13,
  funding_apr_pct: 10.94,
  entry_cost_bps: 6.24,
  round_trip_cost_bps: 13.12,
  breakeven_hours: 104.8,
  ...extra,
});

const pair = (kind, state, a = "0", b = "0") => ({ config: { kind }, state, leg_a: { position: a }, leg_b: { position: b } });

test("a spot market shows its name, a perp its coin", () => {
  assert.equal(marketName("@107", market()), "HYPE/USDC");
  assert.equal(marketName("BTC", perp("BTC")), "BTC");
  assert.equal(marketName("@5", { name: "" }), "@5");
  assert.equal(marketName("ETH", undefined), "ETH");
  assert.ok(isSpot(market()));
  assert.ok(!isSpot(perp("BTC")));
  // an older core sends no kind: every market is a perp
  assert.ok(!isSpot({}));
  assert.ok(!isSpot(undefined));
});

test("a coin looked up in the market list shows its pair's name, an unknown coin stays as is", () => {
  const markets = new Map([market(), perp("BTC")].map((m) => [m.coin, m]));
  assert.equal(nameOf("@107", markets), "HYPE/USDC");
  assert.equal(nameOf("BTC", markets), "BTC");
  assert.equal(nameOf("@999", markets), "@999");
  assert.equal(nameOf("", markets), "");
});

test("spread legs are offered from the perps only, most traded first", () => {
  const markets = [perp("BTC", { volume: 5e8 }), market({ volume: 9e9 }), perp("xyz:NVDA", { volume: 2e8 }), perp("ETH", { volume: 7e8 }), market({ coin: "@1", name: "PURR/USDC", volume: 1e6 })];
  assert.deepEqual(spreadLegOptions(markets), ["ETH", "BTC", "xyz:NVDA"]);
  // an older core sends no kind: every market is a perp
  assert.deepEqual(spreadLegOptions([{ coin: "SOL", volume: 1 }]), ["SOL"]);
});

test("a spot leg stops a spread with the pair's name and the way to trade it", () => {
  assert.equal(spreadLegProblem(perp("BTC"), perp("ETH")), null);
  assert.equal(spreadLegProblem(undefined, perp("ETH")), null);
  for (const [a, b] of [[market(), perp("ETH")], [perp("ETH"), market()]]) {
    const problem = spreadLegProblem(a, b);
    assert.ok(problem?.includes("HYPE/USDC") && problem.includes("Spot-Perp Carry"), problem ?? "no problem");
    assert.ok(!problem.includes("@107"), problem);
  }
});

test("base and quote come from the market, else from its name", () => {
  assert.deepEqual(spotTokens(market()), { base: "HYPE", quote: "USDC" });
  assert.deepEqual(spotTokens(market({ base: null, quote: null })), { base: "HYPE", quote: "USDC" });
  assert.deepEqual(spotTokens({ coin: "PURR/USDC" }), { base: "PURR", quote: "USDC" });
  assert.deepEqual(spotTokens({ coin: "@9", name: "" }), { base: "@9", quote: "" });
});

test("spot prices carry up to 8 decimals, perps keep 6", () => {
  assert.equal(pxDecimals(0.0026373, 0, 8), 7);
  assert.equal(fmtTickPx(0.0026373, 0, 8), "0.0026373");
  assert.equal(fmtTick(0.070469, 0, 8), "0.000001");
  assert.equal(fmtTick(60.539, 2, 8), "0.001");
  assert.equal(fmtTick(60550, 5, 8), "1");
  assert.equal(pxDecimals(0.0026373, 0), 6);
  assert.equal(fmtTickPx(130.45, 3), "130.45");
});

test("the free balance of the token: unknown without a wallet, zero when not held", () => {
  assert.equal(spotAvailable(undefined, market()), null);
  assert.equal(spotAvailable(wallet(), perp("HYPE")), null);
  assert.equal(spotAvailable(wallet(), undefined), null);
  assert.equal(spotAvailable(wallet(), market()), 12.3456);
  // a holding without its market is found by its token
  assert.equal(spotAvailable(wallet(), market({ coin: "@142", name: "UBTC/USDC", base: "UBTC", sz_decimals: 5 })), 0.008);
  assert.equal(spotAvailable(wallet(), market({ coin: "@188", name: "UPUMP/USDC", base: "UPUMP", sz_decimals: 0 })), 0);
  assert.deepEqual(spotFree(wallet(), market()), { token: "HYPE", available: 12.3456, szDecimals: 2 });
  assert.equal(spotFree(undefined, market()), null);
});

test("a sell takes the balance down to the lot", () => {
  assert.equal(sellableSize(12.3456, 2), 12.34);
  assert.equal(sellableSize(12.34, 2), 12.34);
  assert.equal(sellableSize(0.0099, 2), 0);
  assert.equal(sellableSize(5, 0), 5);
  assert.equal(sellableSize(-1, 2), 0);
});

test("no spot shorts: a sell beyond the free balance is refused with the balance", () => {
  const free = { token: "HYPE", available: 12.3456, szDecimals: 2 };
  assert.equal(spotSellProblem(740.4, 60, free), null);
  assert.equal(spotSellProblem(740.404, 60, free), null);
  assert.equal(spotSellProblem(741, 60, free), "only 12.34 HYPE free to sell ($740.40)");
  assert.equal(spotSellProblem(100, 60, { ...free, available: 0 }), "no free HYPE to sell (no shorts on spot)");
  assert.equal(spotSellProblem(100, 60, { ...free, available: 0.004 }), "no free HYPE to sell (no shorts on spot)");
  // nothing to check against: the core decides
  assert.equal(spotSellProblem(5000, 60, null), null);
  assert.equal(spotSellProblem(5000, undefined, free), null);
  assert.equal(spotSellProblem(0, 60, free), null);
});

test("quick size from the spot wallet: USDC for a buy, the token for a sell", () => {
  const free = { token: "HYPE", available: 12.3456, szDecimals: 2 };
  assert.deepEqual(spotPctSize(25, true, 1234.56, free, 60), { usd: 308, note: "25% of $1,234.56 spot USDC free" });
  assert.deepEqual(spotPctSize(10, true, 123.45, free, 60), { usd: 12.34, note: "10% of $123.45 spot USDC free" });
  assert.deepEqual(spotPctSize(50, false, 1234.56, free, 60), { usd: 370, note: "50% of 12.34 HYPE free at 60.000" });
  assert.deepEqual(spotPctSize(100, false, 1234.56, { ...free, available: 0 }, 60), { usd: 0, note: "No free HYPE to sell" });
  assert.deepEqual(spotPctSize(100, true, null, free, 60), { usd: 0, note: "No spot wallet from the engine yet" });
  assert.deepEqual(spotPctSize(100, true, 0, free, 60), { usd: 0, note: "No spot USDC free to buy with" });
  assert.deepEqual(spotPctSize(100, false, 1234.56, free, undefined), { usd: 0, note: "No price yet" });
});

test("break-even reads in hours, a dash while funding does not pay", () => {
  for (const hours of [null, undefined, 0, -3, NaN, Infinity]) assert.equal(breakevenText(hours), "-", String(hours));
  assert.equal(breakevenText(0.04), "<0.1h");
  assert.equal(breakevenText(0.44), "0.4h");
  assert.equal(breakevenText(41.53), "41.5h");
  assert.equal(breakevenText(99.96), "100h");
  assert.equal(breakevenText(1249.6), "1,250h");
});

test("signed values never show a minus on zero and stay narrow from 100", () => {
  assert.equal(signedText(-0.04), "+0.0");
  assert.equal(signedText(4.13), "+4.1");
  assert.equal(signedText(-0.8), "-0.8");
  assert.equal(signedText(99.94), "+99.9");
  assert.equal(signedText(99.96), "+100");
  assert.equal(signedText(-123.4), "-123");
  assert.equal(signedText(null), "-");
  assert.equal(aprText(-0.04), "+0.0%");
  assert.equal(aprText(-3.21), "-3.2%");
  assert.equal(aprText(null), "-");
  assert.equal(costText(6.24), "6.2");
  assert.equal(costText(123.4), "123");
  assert.equal(costText(undefined), "-");
});

test("a radar row: name, basis, funding now and average, entry cost, break-even", () => {
  const cells = carryCells(row());
  assert.deepEqual(
    { ...cells, title: undefined },
    { name: "HYPE/USDC", basis: "+4.1", fundingNow: "+10.9", fundingAvg: "+8.1", fundingSign: 1, entry: "6.2", breakeven: "105h", title: undefined },
  );
  assert.equal(cells.title, "HYPE/USDC: spot 60.540, HYPE perp 60.565; funding +10.9% a year now, +8.1% on average; round trip 13.1 bps; 24h volume spot $12.4M, perp $310.0M");
  const paying = carryCells(row({ funding_apr_pct: -2.06, funding_avg_apr_pct: null, breakeven_hours: null, name: "" }));
  assert.equal(paying.name, "@107");
  assert.equal(paying.fundingNow, "-2.1");
  assert.equal(paying.fundingAvg, "-");
  assert.equal(paying.fundingSign, -1);
  assert.equal(paying.breakeven, "-");
  assert.equal(carryCells(row({ funding_apr_pct: -0.03 })).fundingSign, 0);
});

test("a radar row says where its average comes from, how far it got, and a testnet link", () => {
  const collecting = carryCells(row({ funding_avg_apr_pct: null, funding_avg_note: "collecting 3/15 min" }));
  assert.equal(collecting.fundingAvg, "-", "never 0.00% while nothing is known");
  assert.match(collecting.title, /average collecting 3\/15 min;/);
  const history = carryCells(row({ funding_avg_note: "average of the last 24 h of settled hourly funding" }));
  assert.match(history.title, /\+8\.1% on average \(average of the last 24 h of settled hourly funding\)/);
  const testnet = carryCells(row({ linked_by: "ticker" }));
  assert.match(testnet.title, /testnet: linked by ticker, the two prices are unrelated$/);
  assert.doesNotMatch(carryCells(row({ linked_by: "price" })).title, /testnet/);
});

test("carry links: the market list first, the radar fills the gaps, most traded first", () => {
  const markets = [
    market(),
    market({ coin: "@142", name: "UBTC/USDC", base: "UBTC", carry_perp: "BTC", volume: 30_000_000 }),
    // a token named like a perp but unrelated: never linked
    market({ coin: "@20", name: "PUMP/USDC", base: "PUMP", carry_perp: null, volume: 0 }),
    // linked by the radar while the market list still says null
    market({ coin: "@188", name: "UPUMP/USDC", base: "UPUMP", carry_perp: null, volume: 5_000_000 }),
    perp("HYPE"),
  ];
  const rows = [row({ spot: "@188", perp: "PUMP", name: "UPUMP/USDC", base: "UPUMP" }), row({ perp: "XYZ" })];
  assert.deepEqual(carryLinks(markets, rows), [
    { spot: "@142", perp: "BTC", name: "UBTC/USDC" },
    { spot: "@107", perp: "HYPE", name: "HYPE/USDC" },
    { spot: "@188", perp: "PUMP", name: "UPUMP/USDC" },
  ]);
  assert.deepEqual(carryLinks([], []), []);
  assert.deepEqual(carryLinks([perp("BTC")], []), []);
});

test("a carry's net funding is its perp's", () => {
  assert.ok(Math.abs(carryNetAprPct(0.00001) - 8.76) < 1e-9);
  assert.ok(carryNetAprPct(-0.00002) < 0);
});

test("the preview is asked with a market, its perp and $10 or more", () => {
  assert.deepEqual(carryPreviewBody("@107", "HYPE", 1000), { spot: "@107", perp: "HYPE", usd: 1000 });
  assert.deepEqual(carryPreviewBody("@107", "HYPE", 1000.129), { spot: "@107", perp: "HYPE", usd: 1000.12 });
  assert.equal(carryPreviewBody("", "HYPE", 1000), null);
  assert.equal(carryPreviewBody("@107", null, 1000), null);
  assert.equal(carryPreviewBody("@107", "HYPE", 9.99), null);
  assert.equal(carryPreviewBody("@107", "HYPE", NaN), null);
});

test("short funds stop START with the core's reason, then a size the lot cannot carry", () => {
  assert.equal(previewProblem(null), null);
  assert.equal(previewProblem(preview()), null);
  const reason = "Spot USDC is short by $412.50: move USDC from the perps account to spot, or lower the size";
  assert.equal(previewProblem(preview({ funds_ok: false, reason })), reason);
  assert.equal(previewProblem(preview({ funds_ok: false, reason: null })), "Not enough funds for this carry: lower the size or move USDC.");
  assert.equal(previewProblem(preview({ funds_ok: false, reason: "  " })), "Not enough funds for this carry: lower the size or move USDC.");
  assert.equal(previewProblem(preview({ base_sz: "0" })), "The size buys less than one lot of the spot token: raise it.");
  assert.equal(previewProblem(preview({ base_sz: 0.16, spot_usd: 9.87 })), "After rounding to the lot the spot leg is $9.87: Hyperliquid's minimum is $10, raise the size.");
  // a field the preview leaves out stops nothing
  assert.equal(previewProblem(preview({ funds_ok: undefined })), null);
  assert.equal(previewProblem({ funds_ok: true }), null);
});

test("START names the first problem", () => {
  const ok = { spot: "@107", perp: "HYPE", sizeProblem: null, guardProblem: null, preview: preview() };
  assert.equal(carryBlocked(ok), null);
  assert.equal(carryBlocked({ ...ok, spot: "" }), "Pick a spot market with a linked perp.");
  assert.equal(carryBlocked({ ...ok, perp: null }), "This spot market has no linked perp right now.");
  assert.equal(carryBlocked({ ...ok, sizeProblem: "enter a size", preview: null }), "Size: enter a size.");
  assert.equal(carryBlocked({ ...ok, guardProblem: "sustain between 1 and 1,440 minutes" }), "Funding Guard: sustain between 1 and 1,440 minutes.");
  assert.equal(carryBlocked({ ...ok, preview: preview({ funds_ok: false, reason: "Perps collateral is short by $20.00" }) }), "Perps collateral is short by $20.00");
});

test("START waits for a fresh carry preview", () => {
  const ok = { spot: "@107", perp: "HYPE", sizeProblem: null, guardProblem: null, preview: preview() };
  // none of these inputs yet, or one too old to speak for the market: START says what it waits for
  assert.match(carryBlocked({ ...ok, preview: null }), /^Waiting for the carry preview: /);
  // the last request failed: the reason, on one line
  assert.equal(carryBlocked({ ...ok, preview: null, previewError: "No answer from the local KERF engine. Check that kerf is still running on this computer, then try again.\nBrowser: Failed to fetch" }), "No carry preview: No answer from the local KERF engine. Check that kerf is still running on this computer, then try again.");
  // the form's own problems come first: they are what the user can fix
  assert.equal(carryBlocked({ ...ok, sizeProblem: "min $10 per leg (Hyperliquid)", preview: null }), "Size: min $10 per leg (Hyperliquid).");
});

test("a carry preview goes stale with its inputs and with time", () => {
  const key = '{"spot":"@107","perp":"HYPE","usd":1000}';
  assert.equal(previewFresh(key, key, 1_000, 1_000), true);
  assert.equal(previewFresh(key, key, 1_000, 1_000 + CARRY_PREVIEW_MAX_AGE_MS), true, "two missed polls are within reach");
  // a hidden page does not poll: the answer from before it was hidden says nothing about now
  assert.equal(previewFresh(key, key, 1_000, 1_001 + CARRY_PREVIEW_MAX_AGE_MS), false);
  assert.equal(previewFresh(key, '{"spot":"@107","perp":"HYPE","usd":2000}', 1_000, 1_000), false, "another size");
  assert.equal(previewFresh("", "", 1_000, 1_000), false, "nothing to preview");
});

test("the preview line as text", () => {
  assert.deepEqual(previewText(preview(), "HYPE", 2), {
    base: "16.52 HYPE",
    spot: "$1,000.12",
    margin: "$100.01 at 10x",
    leverageNote: "",
    mode: "standard account: spot USDC pays the spot, perps collateral backs the short",
    basis: "+4.1 bps",
    funding: "+10.9% APR",
    entry: "6.2 bps",
    roundTrip: "13.1 bps",
    breakeven: "105h",
    balances: "spot USDC $2,500.00 free, perps $800.50 free",
  });
  const unified = previewText(preview({ base_sz: 1234, leverage: 3.5, account_mode: "unified", breakeven_hours: null }), "PURR", 0);
  assert.equal(unified.base, "1,234 PURR");
  assert.equal(unified.margin, "$100.01 at 3.5x");
  assert.equal(unified.mode, "unified account: one balance pays the spot and backs the short");
  assert.equal(unified.breakeven, "-");
});

test("the preview says whose leverage the perp margin is counted at: the account's by Hyperliquid, or none read yet", () => {
  // PAPER, and a core that does not say: the line as it was, no note
  assert.equal(previewText(preview({ leverage_source: "paper" }), "HYPE", 2).leverageNote, "");
  assert.equal(previewText(preview({ leverage_source: "paper" }), "HYPE", 2).margin, "$100.01 at 10x");
  // live, read from the exchange
  const read = previewText(preview({ perp_margin_usd: 2.73, leverage: 4, leverage_source: "account" }), "UETH", 4);
  assert.equal(read.margin, "$2.73 at 4x");
  assert.equal(read.leverageNote, "leverage 4x: the account's, read from Hyperliquid");
  // live, not read yet: no margin at a guess, and START is closed with the core's own sentence
  const reason = "The account's leverage on ETH is being read from Hyperliquid: the perp margin of a carry is counted at it - START opens once it is read";
  const unread = preview({ perp_margin_usd: null, leverage: null, leverage_source: "unread", funds_ok: false, reason });
  const text = previewText(unread, "UETH", 4);
  assert.equal(text.margin, "not known yet");
  assert.equal(text.leverageNote, "leverage: not read from Hyperliquid yet");
  assert.ok(!/NaN|\$0\.00 at|at -/.test(JSON.stringify(text)), JSON.stringify(text));
  assert.equal(previewProblem(unread), reason);
  const form = { spot: "@151", perp: "ETH", sizeProblem: null, guardProblem: null, preview: unread };
  assert.equal(carryBlocked(form), reason);
  assert.equal(carryBlocked({ ...form, preview: preview({ perp_margin_usd: 2.73, leverage: 4, leverage_source: "account" }) }), null);
});

test("a carry start buys the spot and shorts its perp, with no TP or SL", () => {
  const body = carryStartBody({
    spot: "@107",
    perp: "HYPE",
    usd: 1000.129,
    slippageBps: 10,
    sliceUsd: 250,
    closeMode: "maker",
    shield: true,
    guard: { min_net_apr_pct: 0, sustain_ms: 900_000 },
  });
  assert.deepEqual(body, {
    kind: "carry",
    leg_a: "@107",
    leg_b: "HYPE",
    long_spread: true,
    usd_per_leg: 1000.12,
    beta: 1,
    tp_pct: null,
    sl_pct: null,
    hedge_slippage_bps: 10,
    slice_usd: 250,
    close_mode: "maker",
    shield_enabled: true,
    funding_guard: { min_net_apr_pct: 0, sustain_ms: 900_000 },
  });
  assert.equal(carryStartBody({ spot: "@107", perp: "HYPE", usd: 50, slippageBps: 10, sliceUsd: null, closeMode: "taker", shield: false, guard: null }).funding_guard, null);
});

test("flatten all asks about the spot only while a carry pair holds a leg", () => {
  assert.equal(holdsCarry(undefined), false);
  assert.equal(holdsCarry([]), false);
  assert.equal(holdsCarry([pair("spread", "open"), pair(undefined, "open")]), false);
  assert.equal(holdsCarry([pair("carry", "open")]), true);
  assert.equal(holdsCarry([pair("carry", "opening")]), true);
  assert.equal(holdsCarry([pair("carry", "closing")]), true);
  assert.equal(holdsCarry([pair("carry", "closed", "12.3", "-12.3")]), false);
  assert.equal(holdsCarry([pair("carry", "failed")]), false);
  assert.equal(holdsCarry([pair("carry", "failed", "12.3", "0")]), true);
  // sold back after a refused hedge: dust at most, nothing to ask about
  assert.equal(holdsCarry([pair("carry", "reverted", "0.0076", "0")]), false);
  assert.deepEqual(flattenBody(false, true), {});
  assert.deepEqual(flattenBody(false, false), {});
  assert.deepEqual(flattenBody(true, true), { sell_spot: true });
  assert.deepEqual(flattenBody(true, false), { sell_spot: false });
});

test("the Funding Guard of a new pair form is OFF, for a carry too, and waits 8 hours once it is switched on", () => {
  const guards = defaultGuards();
  assert.deepEqual(guards, { spread: { on: false, apr: "0", sustain: "480" }, carry: { on: false, apr: "0", sustain: "480" } });
  assert.equal(GUARD_SUSTAIN_DEFAULT_MIN, 480);
  // a new object each time: a form that edits its guard never changes the next form's
  assert.notEqual(defaultGuards().carry, guards.carry);
  // the old 15 minutes was far under a break-even of days
  assert.ok(Number(guards.carry.sustain) >= 8 * 60);
});

test("a sustain under 2 hours is warned about, with the carry's break-even when it is known; from 2 hours up nothing is said", () => {
  assert.equal(GUARD_SUSTAIN_WARN_MIN, 120);
  for (const minutes of [1, 15, 60, 119]) assert.match(guardSustainWarning(minutes), /^Under 2 h: /, `${minutes} min`);
  for (const minutes of [120, 121, 480, 1440]) assert.equal(guardSustainWarning(minutes), null, `${minutes} min`);
  for (const odd of [0, -5, NaN, Infinity]) assert.equal(guardSustainWarning(odd), null, String(odd));
  assert.doesNotMatch(guardSustainWarning(15), /break|round trip to|needs about/);
  assert.match(guardSustainWarning(15, 148.2), /This one needs about 148h of funding to pay for its round trip\./);
  assert.match(guardSustainWarning(15, 148.2), /Use 8 h or more\.$/);
  assert.doesNotMatch(guardSustainWarning(15, null), /needs about/);
});

test("1.2.2: the pair row's Funding Guard chip says the window as it is set (a 90 s window read 2m)", () => {
  assert.equal(guardChipText({ min_net_apr_pct: 15, sustain_ms: 90_000 }), "<15% / 1.5m");
  assert.equal(guardChipText({ min_net_apr_pct: 0, sustain_ms: 120_000 }), "<0% / 2m");
  assert.equal(guardChipText({ min_net_apr_pct: -5, sustain_ms: 8 * 3_600_000 }), "<-5% / 8h");
  assert.equal(guardChipText({ min_net_apr_pct: 2.5, sustain_ms: 45_000 }), "<2.5% / 0.8m");
  // the row prints the helper's words and computes none of its own
  const panel = readFileSync(new URL("../src/components/PairsPanel.tsx", import.meta.url), "utf8");
  assert.ok(panel.includes("Funding Guard {guardChipText(guard.config)}"), "the row calls guardChipText");
  assert.ok(!panel.includes("Math.round(guard.config.sustain_ms"), "no rounding of the window in the panel");
});

test("a sustain is written as a person reads it", () => {
  assert.equal(sustainText(480), "8h");
  assert.equal(sustainText(60), "1h");
  assert.equal(sustainText(150), "2.5h");
  assert.equal(sustainText(15), "15m");
  assert.equal(sustainText(90), "90m");
  assert.equal(sustainText(90_000 / 60_000), "1.5m");
  assert.equal(sustainText(1440), "24h");
  for (const odd of [0, -1, NaN]) assert.equal(sustainText(odd), "-");
});
