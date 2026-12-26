// X-Ray's pure parts: the tape's filters, the watch form's address check, Mirror and Fade (the side,
// the size from a dollar risk, the stop on the market's tick grid, the refusals), the zones a price
// falls in and the texts of the legend, and how the store keeps the view between two pushes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { planRequest, planStopConfig } from "../src/plan.ts";
import {
  HLP_VAULT,
  INTENT_FILTERS,
  NO_ZONES,
  clientFloor,
  followOrder,
  followPrefill,
  followSide,
  followToast,
  intentLabel,
  intentMatches,
  isAddress,
  isWatchedRow,
  magnetNote,
  magnetState,
  mergeXray,
  pauseLeft,
  positionLine,
  positiveNumber,
  prefillHint,
  readAge,
  settingsProblem,
  stopPrice,
  watchProblem,
  watchedAddresses,
  zoneAccounts,
  zoneAtPrice,
  zoneLabel,
  zoneLegend,
  zoneLines,
  zonesFor,
} from "../src/xray.ts";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";

const row = (extra = {}) => ({
  id: 1,
  source: "print",
  coin: "ETH",
  t_ms: 1000,
  seen_ms: 1000,
  buy: true,
  px: 1668.7,
  sz: 120,
  usd: 200_000,
  prints: 2,
  taker: A,
  tag: null,
  maker: B,
  maker_usd: 150_000,
  intent: "open_long",
  confirmed: true,
  before_szi: 0,
  after_szi: 120,
  ...extra,
});

const config = (extra = {}) => ({ enabled: true, min_print_usd: 100_000, min_position_usd: 500_000, budget_per_min: 200, watch: [], scan_markets: ["BTC", "ETH", "HYPE"], ...extra });
const status = (extra = {}) => ({ enabled: true, budget_per_min: 200, used_last_min: 120, weight_per_read: 20, queue: 1, profiles: 4, in_flight: false, paused_until: null, stats: { reads: 9, vault_reads: 0, rate_limited: 0, errors: 0, dropped_queue: 0, last_error: null }, ...extra });
const view = (extra = {}) => ({ coin: "ETH", mid: 1668.7, network: "mainnet", note: null, rows: [row()], magnets: [], whales: [], status: status(), config: config(), scan_markets: ["BTC", "ETH", "HYPE"], ...extra });

// the tape's filters

test("the intent filter: opens, closes, flips and liquidations; an order whose account was not read is in All only", () => {
  const intents = ["open_long", "add_long", "close_long", "open_short", "add_short", "close_short", "flip", "liquidation", null];
  const pick = (filter) => intents.filter((intent) => intentMatches(filter, intent));
  assert.deepEqual(pick("all"), intents);
  assert.deepEqual(pick("opens"), ["open_long", "add_long", "open_short", "add_short"]);
  assert.deepEqual(pick("closes"), ["close_long", "close_short"]);
  assert.deepEqual(pick("flips"), ["flip", "liquidation"]);
  assert.deepEqual(INTENT_FILTERS.map((filter) => filter.label), ["All", "Opens", "Closes", "Flip/Liq"]);
});

test("the size filter only raises the desk's own limit: a lower value shows nothing the desk did not send", () => {
  assert.equal(clientFloor("", 100_000), 0);
  assert.equal(clientFloor("50000", 100_000), 0, "under the limit changes nothing");
  assert.equal(clientFloor("100000", 100_000), 0, "at the limit changes nothing");
  assert.equal(clientFloor("250000", 100_000), 250_000);
  assert.equal(clientFloor("abc", 100_000), 0);
  assert.equal(clientFloor("-5", 100_000), 0);
  assert.equal(clientFloor("  300000 ", 100_000), 300_000);
  assert.equal(clientFloor("1e6", 100_000), 1_000_000);
});

test("only watched: a watched address, a read row or a label that is not 'whale'; the vault members the desk named count", () => {
  const xray = view({ config: config({ watch: [{ address: A.toUpperCase().replace("0X", "0x"), label: "desk", kind: "whale", added_ms: 1 }] }), whales: [{ address: C, label: "HLP · 2", kind: null, vault: HLP_VAULT, account_value: 1, read_ms: 1, positions: 1, largest_usd: 1, position: null }, { address: B, label: null, kind: null, vault: null, account_value: 1, read_ms: 1, positions: 1, largest_usd: 1, position: null }] });
  const watched = watchedAddresses(xray);
  assert.ok(watched.has(A) && watched.has(C) && !watched.has(B), "the watch list and the members, in lower case");
  assert.equal(isWatchedRow(row({ taker: A }), watched), true);
  assert.equal(isWatchedRow(row({ taker: C }), watched), true);
  assert.equal(isWatchedRow(row({ taker: B }), watched), false);
  assert.equal(isWatchedRow(row({ taker: B, tag: "whale" }), watched), false, "a large account is not a watched one");
  assert.equal(isWatchedRow(row({ taker: B, tag: "HLP · 4" }), watched), true, "a member the list of whales did not reach");
  assert.equal(isWatchedRow(row({ taker: B, source: "read" }), watched), true);
});

test("what an order did, in words, for the tooltip of its badge: the desk's own labels", () => {
  const all = ["open_long", "add_long", "close_long", "open_short", "add_short", "close_short", "flip", "liquidation"];
  assert.deepEqual(all.map(intentLabel), ["Open long", "Add long", "Close long", "Open short", "Add short", "Close short", "Flip / reverse", "Liquidation"]);
});

// the watch form and the settings

test("an address is 0x and 40 hex digits; the form says why one is refused", () => {
  assert.equal(isAddress(HLP_VAULT), true);
  assert.equal(isAddress(` ${A} `), true, "the form trims");
  assert.equal(isAddress(A.toUpperCase().replace("0X", "0x")), true);
  for (const bad of ["", "0x", "0x1234", A.slice(0, -1), `${A}0`, A.replace("0x", "0z"), "00000000000000000000000000000000000000a1", `0x${"g".repeat(40)}`]) assert.equal(isAddress(bad), false, bad);
  assert.equal(watchProblem("", []), "paste the account's address");
  assert.equal(watchProblem("0x12", []), "an address is 0x and 40 hex digits");
  assert.equal(watchProblem(A, []), null);
  const full = Array.from({ length: 200 }, (_, i) => ({ address: `0x${String(i).padStart(40, "0")}` }));
  assert.match(watchProblem(A, full), /at most 200/);
  assert.equal(watchProblem(full[3].address, full), null, "an address already listed is a change of its label, not a new one");
});

test("the settings are checked as the desk checks them", () => {
  assert.equal(settingsProblem("100000", "500000", 200), null);
  assert.match(settingsProblem("999", "500000", 200), /at least \$1,000/);
  assert.match(settingsProblem("", "500000", 200), /at least \$1,000/);
  assert.match(settingsProblem("100000", "9999", 200), /at least \$10,000/);
  assert.match(settingsProblem("100000", "500000", 39), /40 to 240/);
  assert.match(settingsProblem("100000", "500000", 241), /40 to 240/);
  assert.match(settingsProblem("100000", "500000", 150.5), /40 to 240/);
  assert.equal(settingsProblem("1000", "10000", 40), null);
  assert.equal(settingsProblem("1000", "10000", 240), null);
  assert.equal(positiveNumber("25"), 25);
  assert.equal(positiveNumber("0"), null);
  assert.equal(positiveNumber(""), null);
  assert.equal(positiveNumber("1e3"), 1000);
});

// Mirror and Fade

const ETH = { coin: "ETH", name: "ETH", sz_decimals: 4, px_max_decimals: 6, kind: "perp" };
const makerForm = {
  sizing: "usd",
  usd: "1000",
  coins: "",
  risk: "100",
  riskPct: "0.5",
  entryPx: "1700",
  stop: "",
  tpPx: "1800",
  leverage: "",
  offset: 1,
  maxChase: "80",
  slice: "250",
  reduceOnly: true,
  shield: false,
  stealth: true,
  split: true,
  strict: true,
  stopDraft: { on: false, mode: "pct", stop: "2", tp: "" },
};

const follow = (extra = {}) => followOrder({ row: row(), mode: "mirror", riskText: "25", stopPctText: "0.6", price: 1668.7, market: ETH, base: makerForm, ...extra });

test("Mirror goes the way the order went, Fade the other way", () => {
  assert.equal(followSide(true, "mirror"), true);
  assert.equal(followSide(true, "fade"), false);
  assert.equal(followSide(false, "mirror"), false);
  assert.equal(followSide(false, "fade"), true);
  assert.equal(follow().isBuy, true);
  assert.equal(follow({ mode: "fade" }).isBuy, false);
  assert.equal(follow({ row: row({ buy: false }) }).isBuy, false);
  assert.equal(follow({ row: row({ buy: false }), mode: "fade" }).isBuy, true);
});

test("a stop is on the tick grid and never nearer than asked: a buy's rounded down, a sell's up", () => {
  // ETH at 1668.7 has one decimal (five significant figures): the tick is 0.1
  assert.equal(stopPrice(1668.7, true, 0.6, 4, 6), 1658.6, "1658.6878 down to the grid");
  assert.equal(stopPrice(1668.7, false, 0.6, 4, 6), 1678.8, "1678.7122 up to the grid");
  // a price with more decimals, a market whose tick is whole
  assert.equal(stopPrice(0.07839, true, 0.6, 0, 6), 0.077919, "PURR: five significant figures");
  assert.equal(stopPrice(59956, true, 0.6, 5, 6), 59596, "BTC: a whole tick");
  assert.equal(stopPrice(59956, false, 0.6, 5, 6), 60316);
  for (const [px, pct, buy, szd] of [[1668.7, 0.6, true, 4], [64.104, 1.25, false, 2], [71.855, 0.05, true, 2], [9.123, 20, false, 1], [0.512, 0.6, true, 0], [1234.56, 0.6, false, 3]]) {
    const stop = stopPrice(px, buy, pct, szd, 6);
    const decimals = Math.max(0, Math.min(4 - Math.floor(Math.log10(Number(stop.toPrecision(5)))), 6 - szd));
    assert.equal(Number(stop.toFixed(decimals)), stop, `${stop} has at most ${decimals} decimals`);
    const away = Math.abs(stop / px - 1) * 100;
    assert.ok(away >= pct - 1e-9, `${pct}% asked, ${away}% given`);
    assert.ok(buy ? stop < px : stop > px);
  }
  assert.equal(stopPrice(0, true, 0.6, 4, 6), 0);
  assert.equal(stopPrice(100, true, 0, 4, 6), 0);
  assert.equal(stopPrice(100, true, Number.NaN, 4, 6), 0);
});

test("the order is the Smart Maker form's own risk sizing with the stop switched on: its plan request, its exchange stop", () => {
  const order = follow();
  assert.equal(order.ok, true);
  assert.equal(order.coin, "ETH");
  assert.equal(order.stopPx, 1658.6);
  assert.equal(order.riskUsd, 25);
  assert.equal(order.stopPct, 0.6);
  const form = order.form;
  assert.equal(form.sizing, "risk");
  assert.equal(form.risk, "25");
  assert.equal(form.stop, "1658.6");
  assert.equal(form.stopDraft.on, true, "the stop goes to the exchange");
  assert.equal(form.entryPx, "", "the order goes at the touch");
  assert.equal(form.tpPx, "");
  // the execution tuning of the form stays; what does not fit an order that opens a position goes
  assert.deepEqual([form.offset, form.maxChase, form.shield, form.strict], [1, "80", false, true]);
  assert.deepEqual([form.reduceOnly, form.split, form.slice, form.stealth], [false, false, "", false]);
  // what the form sends: /api/order/plan in the risk mode with the stop price, and the exchange stop it gives the core
  assert.deepEqual(planRequest("ETH", true, form), { coin: "ETH", is_buy: true, mode: "risk_usd", value: 25, maker: true, stop_px: 1658.6 });
  assert.deepEqual(planStopConfig(form), { stop_px: 1658.6 });
  // a sell's stop is above
  const sell = follow({ mode: "fade" });
  assert.equal(sell.stopPx, 1678.8);
  assert.deepEqual(planRequest("ETH", false, sell.form), { coin: "ETH", is_buy: false, mode: "risk_usd", value: 25, maker: true, stop_px: 1678.8 });
  // the form it was made from is not changed
  assert.equal(makerForm.sizing, "usd");
  assert.equal(makerForm.stopDraft.on, false);
  // the most the risk can size at that stop: the loss at the stop is the risk
  assert.ok(Math.abs(order.ceilingUsd * (Math.abs(1668.7 - 1658.6) / 1668.7) - 25) < 1e-9);
});

test("a Mirror or a Fade is refused, with the reason, before anything is sent", () => {
  const reason = (extra) => {
    const order = follow(extra);
    assert.equal(order.ok, false);
    return order.reason;
  };
  assert.match(reason({ market: { ...ETH, kind: "spot", name: "HYPE/USDC" } }), /^Mirror: HYPE\/USDC is a spot market/);
  assert.match(reason({ market: undefined, mode: "fade" }), /^Fade: ETH is not a market of this network/);
  assert.match(reason({ stale: "no connection to the local KERF engine" }), /stale data on ETH/);
  assert.match(reason({ riskText: "" }), /enter the risk in dollars/);
  assert.match(reason({ riskText: "0" }), /enter the risk in dollars/);
  assert.match(reason({ riskText: "-3" }), /enter the risk in dollars/);
  assert.match(reason({ stopPctText: "" }), /the stop is 0.05% to 20% from the price \(it is empty\)/);
  assert.match(reason({ stopPctText: "0.01" }), /the stop is 0.05% to 20%/);
  assert.match(reason({ stopPctText: "25" }), /the stop is 0.05% to 20%/);
  assert.match(reason({ stopPctText: "abc" }), /the stop is 0.05% to 20%/);
  assert.match(reason({ price: undefined }), /has no price yet/);
  assert.match(reason({ price: 0 }), /has no price yet/);
  // under Hyperliquid's $10 minimum: $0.05 at a 0.6% stop (1658.6 is 0.605% down) is $8.26 at most
  assert.match(reason({ riskText: "0.05" }), /at most \$8\.26 of size, under Hyperliquid's \$10 minimum: raise the risk or tighten the stop/);
  assert.equal(follow({ riskText: "0.07" }).ok, true, "$0.07 at that stop is $11.57");
});

test("what a started Mirror says in its toast", () => {
  assert.equal(followToast("mirror", true, "ETH", 7, 4150.4, 25, 1658.6, (px) => px.toFixed(1)), "Mirror: Smart Maker #7 started · Buy ETH $4,150 · risk $25 · Exchange stop 1658.6");
  assert.match(followToast("fade", false, "BTC", 8, 10_000, 25, 60_316, String), /^Fade: Smart Maker #8 started · Sell BTC/);
});

// Mirror and Fade of a position in a dossier: the Order Entry form is filled in, nothing is sent

const HYPE_PERP = { coin: "HYPE", name: "HYPE", kind: "perp" };
const prefillForm = { sizing: "usd", usd: "250", coins: "", risk: "40", riskPct: "0.5", stop: "" };
const prefill = (extra = {}) => followPrefill({ coin: "HYPE", long: true, mode: "mirror", market: HYPE_PERP, marketsLoaded: true, network: "mainnet", selectedCoin: "HYPE", form: prefillForm, defaults: { usd: "1000" }, ...extra });

test("Mirror takes the account's side of its position, Fade the other, on that position's market", () => {
  const long = prefill();
  assert.equal(long.ok, true);
  assert.deepEqual([long.coin, long.isBuy, long.name], ["HYPE", true, "HYPE"]);
  assert.equal(prefill({ mode: "fade" }).isBuy, false);
  assert.equal(prefill({ long: false }).isBuy, false);
  assert.equal(prefill({ long: false, mode: "fade" }).isBuy, true);
  // the market's own name where it has one (a HIP-3 market, a pair)
  assert.equal(prefill({ coin: "xyz:TSLA", market: { coin: "xyz:TSLA", name: "xyz:TSLA", kind: "perp" } }).name, "xyz:TSLA");
});

test("the size is the user's own, never the account's: the form's notional, else the Setup default, else $1,000", () => {
  const same = prefill();
  assert.deepEqual(same.patch, { reduceOnly: false, split: false, sizing: "usd", usd: "250" });
  assert.equal(same.size, "$250");
  assert.equal(same.toast, "Order panel set: Buy HYPE $250 - check it and press its button");
  // a blank or broken notional falls back to what Setup starts an order with, then to $1,000
  assert.equal(prefill({ form: { ...prefillForm, usd: "" } }).patch.usd, "1000");
  assert.equal(prefill({ form: { ...prefillForm, usd: "abc" }, defaults: { usd: " 75 " } }).patch.usd, "75");
  assert.equal(prefill({ form: { ...prefillForm, usd: "0" }, defaults: { usd: "" } }).patch.usd, "1000");
  assert.equal(prefill({ form: { ...prefillForm, usd: "1250.5" } }).toast, "Order panel set: Buy HYPE $1,250.5 - check it and press its button");
  // it fills in a position with reduce-only and split switched off, and nothing else
  assert.deepEqual(Object.keys(same.patch).sort(), ["reduceOnly", "sizing", "split", "usd"]);
  assert.equal(prefill({ mode: "fade", long: true }).toast, "Order panel set: Sell HYPE $250 - check it and press its button");
});

test("a size in coins belongs to its market, a risk to its stop: the form keeps what it can carry over and says what is left to do", () => {
  // coins typed for the market on screen are kept; typed for another market they are not (30 HYPE is not 30 BTC)
  const coins = { ...prefillForm, sizing: "size", coins: "30" };
  const kept = prefill({ form: coins });
  assert.deepEqual(kept.patch, { reduceOnly: false, split: false });
  assert.equal(kept.toast, "Order panel set: Buy HYPE size 30 - check it and press its button");
  const other = prefill({ form: coins, selectedCoin: "BTC" });
  assert.deepEqual(other.patch, { reduceOnly: false, split: false, sizing: "usd", usd: "250" }, "back to a notional");
  assert.equal(prefill({ form: { ...coins, coins: "" } }).patch.sizing, "usd");
  // a dollar risk needs its stop: carried over with a stop in the form for this market, else the toast asks for one
  const risk = { ...prefillForm, sizing: "risk", risk: "40", stop: "30.5" };
  assert.equal(prefill({ form: risk }).toast, "Order panel set: Buy HYPE risk $40 - check it and press its button");
  assert.equal(prefill({ form: risk, selectedCoin: "BTC" }).toast, "Order panel set: Buy HYPE risk $40 - set the stop, check it and press its button");
  assert.equal(prefill({ form: { ...risk, stop: "" } }).toast, "Order panel set: Buy HYPE risk $40 - set the stop, check it and press its button");
  assert.deepEqual(prefill({ form: risk }).patch, { reduceOnly: false, split: false }, "the form's sizing stays");
  const pct = { ...prefillForm, sizing: "risk_pct", riskPct: "0.5", stop: "30.5" };
  assert.equal(prefill({ form: pct }).toast, "Order panel set: Buy HYPE risk 0.5% of equity - check it and press its button");
  assert.equal(prefill({ form: { ...pct, riskPct: "" } }).patch.sizing, "usd");
});

test("where the form cannot take the market the button is off, with the whole reason and a few words for the line next to it", () => {
  const refused = (extra) => {
    const plan = prefill(extra);
    assert.equal(plan.ok, false);
    return plan;
  };
  const spot = refused({ market: { coin: "@107", name: "HYPE/USDC", kind: "spot" }, coin: "@107" });
  assert.equal(spot.short, "spot market");
  assert.equal(spot.reason, "HYPE/USDC is a spot market: Mirror and Fade open a perp position");
  const missing = refused({ market: undefined, coin: "xyz:GONE", network: "testnet" });
  assert.equal(missing.short, "not on this network");
  assert.equal(missing.reason, "GONE is not a market of this network (testnet)");
  const loading = refused({ marketsLoaded: false, market: undefined });
  assert.equal(loading.short, "markets not loaded");
  assert.match(loading.reason, /has not loaded here yet/);
  const popout = refused({ popout: true });
  assert.equal(popout.short, "the order panel is in the desk window");
  assert.match(popout.reason, /in the desk's main window, not in this pop-out/);
  // the order the reasons are given in: a pop-out first, then a market list not loaded, then a market that is not there
  assert.equal(refused({ popout: true, marketsLoaded: false, market: undefined }).short, "the order panel is in the desk window");
  assert.equal(refused({ marketsLoaded: false, market: { coin: "@107", name: "HYPE/USDC", kind: "spot" } }).short, "markets not loaded");
});

test("a button's tooltip says whose position it is and that nothing is sent", () => {
  const mirror = prefillHint("mirror", true, "BTC");
  assert.match(mirror, /^Mirror \(Follow\): the account is long BTC, so this sets the Order panel to Buy BTC with your own size/);
  assert.match(mirror, /Nothing is sent: check the panel and press its button\.$/);
  assert.match(prefillHint("fade", true, "BTC"), /^Fade: the account is long BTC, so this sets the Order panel to Sell BTC/);
  assert.match(prefillHint("fade", false, "ETH"), /the account is short ETH, so this sets the Order panel to Buy ETH/);
});

// zones

const zone = (extra = {}) => ({ side: "long", lo: 1600, hi: 1610, px: 1605, notional_usd: 12_400_000, wallets: 7, distance_bps: -184, ...extra });

test("a price row is in the zone it meets: half a tick either side of the row against the zone's prices", () => {
  const zones = [zone({ lo: 1600, hi: 1610 }), zone({ side: "short", lo: 1750, hi: 1750, px: 1750, notional_usd: 3_000_000, wallets: 2, distance_bps: 487 })];
  assert.equal(zoneAtPrice(zones, 1605, 0.1), zones[0]);
  assert.equal(zoneAtPrice(zones, 1600, 0.1), zones[0], "the zone's low edge");
  assert.equal(zoneAtPrice(zones, 1610, 0.1), zones[0], "its high edge");
  assert.equal(zoneAtPrice(zones, 1610.2, 0.1), null);
  assert.equal(zoneAtPrice(zones, 1599.9, 0.1), null);
  assert.equal(zoneAtPrice(zones, 1750, 0.1), zones[1], "a zone of one price is on its row");
  assert.equal(zoneAtPrice(zones, 1750.1, 0.1), null);
  // a coarse row covers the price next to it
  assert.equal(zoneAtPrice(zones, 1750.4, 1), zones[1]);
  // two zones on one row: the larger notional
  const both = [zone({ lo: 1600, hi: 1600, notional_usd: 1 }), zone({ lo: 1600.04, hi: 1600.04, notional_usd: 9 })];
  assert.equal(zoneAtPrice(both, 1600, 0.1), both[1]);
  assert.equal(zoneAtPrice([], 1600, 0.1), null);
});

test("a zone's label and tooltip: notional, wallets, distance in bps, its prices, and that these are positions X-Ray read", () => {
  assert.equal(zoneLabel(zone()), "$12.4M · 7 · -184 bps");
  assert.equal(zoneLabel(zone({ side: "short", notional_usd: 950_000, wallets: 1, distance_bps: 52.4 })), "$950.0K · 1 · +52 bps");
  const lines = zoneLines(zone(), (px) => px.toFixed(1));
  assert.deepEqual(lines, ["Longs liquidated here", "$12,400,000 in 7 wallets", "-184 bps from the price", "1600.0 - 1610.0", "positions X-Ray has read, not the whole market"]);
  assert.equal(zoneLines(zone({ side: "short", lo: 1750, hi: 1750, wallets: 1 }), String)[0], "Shorts liquidated here");
  assert.equal(zoneLines(zone({ lo: 1750, hi: 1750, wallets: 1 }), String)[1], "$12,400,000 in 1 wallet");
  assert.equal(zoneLines(zone({ lo: 1750, hi: 1750 }), String)[3], "1750");
  assert.equal(zoneLegend(7), "magnets: positions read by X-Ray, 7 accounts");
  assert.equal(zoneLegend(1), "magnets: positions read by X-Ray, 1 account");
  assert.equal(zoneLegend(0), "magnets: positions read by X-Ray, 0 accounts");
  assert.equal(zoneAccounts([zone(), zone({ wallets: 3 })]), 10);
  assert.equal(zoneAccounts([]), 0);
});

test("zones are only for the market the X-Ray view is about, and the legend says why there are none", () => {
  const zones = [zone()];
  assert.equal(zonesFor(view({ magnets: zones }), "ETH"), zones, "the same list, not a copy");
  assert.equal(zonesFor(view({ magnets: zones }), "BTC"), NO_ZONES);
  assert.equal(zonesFor(null, "ETH"), NO_ZONES);
  assert.equal(magnetState(view(), "ETH"), "ok");
  assert.equal(magnetState(view(), "BTC"), "other:ETH");
  assert.equal(magnetState(view({ status: status({ enabled: false }) }), "ETH"), "off");
  assert.equal(magnetState(null, "ETH"), "waiting");
  assert.equal(magnetNote("ok"), null);
  assert.equal(magnetNote("waiting"), "magnets: waiting for X-Ray");
  assert.match(magnetNote("off"), /X-Ray is off/);
  assert.equal(magnetNote("other:ETH"), "magnets: X-Ray reads the selected market only (ETH)");
});

// what a read says

test("a position on one line, a read's age and the pause countdown", () => {
  const position = { coin: "ETH", szi: 12.5, entry_px: 1650, position_value: 20_858, liquidation_px: 1480.5, leverage: 10, cross: true, unrealized_pnl: 235 };
  const fmt = (px) => px.toFixed(1);
  assert.equal(positionLine(position, fmt, (sz) => sz.toFixed(2)), "Long 12.50 @ 1650.0 · liq 1480.5 · 10x cross");
  assert.equal(positionLine({ ...position, szi: -3, liquidation_px: null, leverage: 5.5, cross: false }, fmt, String), "Short 3 @ 1650.0 · no liquidation price · 5.5x isolated");
  assert.equal(positionLine(null, fmt, String), "no position");
  assert.equal(readAge(null, 1000), "not read");
  assert.equal(readAge(10_000, 22_000), "12 s ago");
  assert.equal(readAge(10_000, 10_000 + 5 * 60_000), "5 min ago");
  assert.equal(readAge(0, 3 * 3_600_000), "3 h ago");
  assert.equal(readAge(50_000, 1_000), "0 s ago", "a read in the core's future is now");
  assert.equal(pauseLeft(null, 5), 0);
  assert.equal(pauseLeft(5_000, 5_000), 0);
  assert.equal(pauseLeft(35_000, 5_000), 30);
  assert.equal(pauseLeft(5_001, 5_000), 1);
});

// the store

test("a push keeps every part that did not change as it was, so a panel that reads one part does not render for another", () => {
  const first = mergeXray(null, view());
  assert.equal(first.rows.length, 1);
  // the same push again: the very same view
  assert.equal(mergeXray(first, JSON.parse(JSON.stringify(view()))), first);
  // the budget moved: the status is new, every other part is the one before
  const moved = mergeXray(first, JSON.parse(JSON.stringify(view({ status: status({ used_last_min: 140, queue: 0 }) }))));
  assert.notEqual(moved, first);
  assert.equal(moved.status.used_last_min, 140);
  for (const key of ["rows", "magnets", "whales", "config", "scan_markets"]) assert.equal(moved[key], first[key], `${key} keeps its identity`);
  // a zone came: the zones are new and the rows are not
  const zoned = mergeXray(moved, JSON.parse(JSON.stringify(view({ status: status({ used_last_min: 140, queue: 0 }), magnets: [zone()] }))));
  assert.equal(zoned.rows, first.rows);
  assert.equal(zoned.status, moved.status);
  assert.equal(zoned.magnets.length, 1);
  // a new row: the rows are new and the zones are not
  const rowed = mergeXray(zoned, JSON.parse(JSON.stringify(view({ status: status({ used_last_min: 140, queue: 0 }), magnets: [zone()], rows: [row({ id: 2 }), row()] }))));
  assert.equal(rowed.magnets, zoned.magnets);
  assert.equal(rowed.rows.length, 2);
  // another market: its own view, with the fields a core without them would leave out given their empty value
  const other = mergeXray(rowed, { ...JSON.parse(JSON.stringify(view({ coin: "BTC" }))), note: undefined, mid: undefined });
  assert.equal(other.coin, "BTC");
  assert.equal(other.note, null);
  assert.equal(other.mid, null);
});
