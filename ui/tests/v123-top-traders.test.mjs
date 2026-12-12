// Top traders (X-Ray, opt-in) on the page, with no browser (the page half is v123-top-traders-visual.test.mjs): what the view of the desk looks like and how it is
// kept, the words of each state, the one consent and what it names, the table's filters and sorts, the lines the chart draws (at most ten ranks, near lines
// merged, a view of another market has none), the alert's link to the trader, and that the chart's `Top` overlay is off by default and read leniently.

import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_OVERLAYS, OVERLAY_IDS, OVERLAY_INFO, parseOverlays, toggled } from "../src/chartOverlays.ts";
import { alertToast } from "../src/notices.ts";
import {
  CHANGE_BADGES,
  CONSENT_ENABLE,
  CONSENT_POINTS,
  CONSENT_TITLE,
  DEFAULT_FILTERS,
  LIVE_ALLOWANCE,
  LIVE_MAX,
  LIVE_STREAMS_HELP,
  LIVE_STREAMS_NONE,
  LOADING_CARD,
  MARKS_MAX_RANKS,
  OFF_CARD,
  TESTNET_CARD,
  TOP_BUDGET_OF,
  TOP_HOST,
  TOP_WINDOWS,
  budgetLine,
  chartLines,
  isTopView,
  isTopWindow,
  lastGoodWords,
  fillLine,
  leverageWords,
  lineTip,
  liveBadge,
  liveFillsOf,
  liveMark,
  liveMaxOf,
  liveStreamOptions,
  liqDistancePct,
  mergeTopTraders,
  nextTryWords,
  noDataCard,
  pausedFor,
  pickWarning,
  plainUsd,
  positionChips,
  rankOfAlert,
  readWords,
  roiWords,
  signedUsd,
  staleBanner,
  stateChip,
  streamsFor,
  switchWords,
  tagSize,
  topReason,
  traderName,
  visibleTraders,
  windowLabel,
} from "../src/topTraders.ts";

const NOW = 1_795_800_000_000;
const ADDRESS = (n) => `0x${String(n).padStart(2, "0").repeat(20)}`;

const position = (coin, szi, entry, extra = {}) => ({ coin, side: szi > 0 ? "long" : "short", szi, size: Math.abs(szi), entry_px: entry, mark_px: entry * 1.01, liquidation_px: szi > 0 ? entry * 0.8 : entry * 1.2, unrealized_pnl: szi * entry * 0.01, leverage: 10, cross: true, position_value: Math.abs(szi) * entry * 1.01, ...extra });
const trader = (rank, extra = {}) => ({ rank, address: ADDRESS(rank), name: rank % 2 ? `Trader${rank}` : null, label: rank % 2 ? `Trader${rank}` : `0x${rank}..ab`, pnl: 1_000_000 / rank, roi: 0.5 / rank, volume: 5e7, account_value: 4e6, perp_value: 3e6, read_ms: NOW - 20_000, stale: false, error: null, positions: [], positions_total: 0, exposure_usd: 0, ...extra });
const mark = (rank, side, entry, liq, extra = {}) => ({ rank, address: ADDRESS(rank), label: `Trader${rank}`, name: `Trader${rank}`, side, size: 12.4 / rank, entry_px: entry, liquidation_px: liq, unrealized_pnl: 1500 * rank, leverage: 10, position_value: 1e5, read_ms: NOW - 10_000, stale: false, ...extra });
const view = (extra = {}) => ({
  t: "top_traders",
  enabled: true,
  state: "ok",
  reason: null,
  last_good_ms: NOW - 120_000,
  at_ms: NOW,
  network: "mainnet",
  settings: { count: 20, window: "week", alerts: true },
  note: null,
  source: { host: TOP_HOST, checks: 3, downloads: 1, not_modified: 2, last_ok_ms: NOW - 120_000, last_download_ms: NOW - 120_000, next_check_ms: NOW + 600_000, refresh_every_ms: 1_200_000, bytes: 39_042_296, rows: 47_744, rows_skipped: 0, took_ms: 16_400, error: null },
  coin: "BTC",
  status: { window: "week", count: 20, traders: 20, read: 20, period_ms: 60_000, spacing_ms: 3_000, budget_per_min: 40, weight_per_read: 2, used_last_min: 38, in_flight: false, paused_until: null, stats: { reads: 54, errors: 0, rate_limited: 0, events: 2, last_error: null } },
  traders: [trader(1), trader(2), trader(3)],
  events: [],
  marks: [],
  ...extra,
});

test("the view of the desk: a shape check keeps only what has the fields the panel reads, and a part that did not change stays the same object", () => {
  assert.equal(isTopView(view()), true);
  assert.equal(isTopView(view({ state: "off", traders: [], events: [], marks: [], status: undefined })), true, "off has no status");
  for (const bad of [null, "x", 7, {}, { state: "ok" }, { ...view(), state: "weird" }, { ...view(), traders: null }, { ...view(), settings: null }]) assert.equal(isTopView(bad), false, JSON.stringify(bad)?.slice(0, 40));
  const first = mergeTopTraders(null, view());
  const heartbeat = mergeTopTraders(first, JSON.parse(JSON.stringify(view({ at_ms: NOW + 10_000 }))));
  assert.equal(heartbeat.traders, first.traders, "the table is the same object: no redraw");
  assert.equal(heartbeat.marks, first.marks);
  assert.equal(heartbeat.at_ms, NOW + 10_000, "but the clock moved");
  assert.equal(mergeTopTraders(heartbeat, JSON.parse(JSON.stringify(view({ at_ms: NOW + 10_000 })))), heartbeat, "nothing at all changed: the same view");
  const moved = mergeTopTraders(first, JSON.parse(JSON.stringify(view({ marks: [mark(1, "long", 47_100, 41_000)] }))));
  assert.notEqual(moved.marks, first.marks);
  assert.equal(moved.traders, first.traders, "the traders did not change");
  assert.equal(mergeTopTraders(first, view({ state: "stale", reason: "the leaderboard host answered HTTP 503" })).state, "stale");
});

test("each state has its own chip and its own words: off, loading, ok, stale, no data, not on testnet", () => {
  assert.deepEqual(["off", "loading", "ok", "stale", "no_data", "unavailable"].map((state) => stateChip(state).label), ["OFF", "LOADING", "OK", "STALE", "NO DATA", "NOT ON TESTNET"]);
  // off says what it is, what switching it on does and the host
  assert.equal(OFF_CARD.title, "Top traders is off");
  assert.match(OFF_CARD.lines.join(" "), /best traders on Hyperliquid by profit/);
  assert.match(OFF_CARD.lines.join(" "), /downloads one public file, the leaderboard, from stats-data\.hyperliquid\.xyz \(about 39 MB, about once an hour\)/);
  assert.match(OFF_CARD.lines.join(" "), /not part of their documented API/);
  // loading: how long
  assert.match(LOADING_CARD.title, /Reading the leaderboard/);
  assert.match(LOADING_CARD.lines[0], /39 MB.*up to about 20 seconds/);
  // no data: the desk's reason, the time of the last good read, the next try
  const reason = "the leaderboard host answered HTTP 503";
  const card = noDataCard({ reason, last_good_ms: NOW - 180_000, at_ms: NOW, source: { next_check_ms: NOW + 120_000 } });
  assert.equal(card.title, "No data");
  assert.deepEqual(card.lines, [reason, "Last good read: 3 min ago", "Next try in 2 min"]);
  assert.deepEqual(noDataCard({ reason: null, last_good_ms: null, at_ms: NOW, source: { next_check_ms: null } }).lines, ["The leaderboard could not be read.", "Last good read: never", "Next try soon"]);
  // stale: the ranking of when, and that the positions are still read
  assert.equal(staleBanner({ reason, last_good_ms: NOW - 3_600_000 * 2, at_ms: NOW }), `The leaderboard could not be refreshed: ${reason}. This is the ranking of 2 h ago; positions are still read.`);
  // testnet
  assert.equal(TESTNET_CARD.title, "Not available on testnet");
  assert.equal(TESTNET_CARD.lines[0], "Top traders follows Hyperliquid's mainnet leaderboard; this desk is on testnet.");
  assert.equal(lastGoodWords(null, NOW), "never");
  assert.equal(lastGoodWords(0, NOW), "never");
  assert.equal(nextTryWords(NOW + 3_000, NOW), "now");
  assert.equal(nextTryWords(NOW + 45_000, NOW), "in 45 s");
  assert.equal(nextTryWords(NOW + 3 * 3_600_000, NOW), "in 3 h");
});

test("the consent names the host, says the file is Hyperliquid's own but not documented, what is sent, the budget, and that it can be switched off at any time", () => {
  const text = CONSENT_POINTS.join("\n");
  assert.equal(CONSENT_TITLE, "Switch on Top traders");
  assert.equal(CONSENT_ENABLE, "Switch on Top traders");
  assert.match(text, /stats-data\.hyperliquid\.xyz/, "the host");
  assert.match(text, /Hyperliquid's own leaderboard/, "whose file it is");
  assert.match(text, /not part of Hyperliquid's documented API/, "that it is not documented");
  assert.match(text, /can change or remove it without notice/);
  assert.match(text, /plain GET of that one file/, "what is sent");
  assert.match(text, /No key, no address, no cookie, nothing about you or your account/);
  assert.match(text, /40 request weight a minute out of the 1,200/, "the budget");
  assert.equal(TOP_BUDGET_OF, 1200);
  assert.match(text, /switch it off at any time, in one click and with no question/);
  // the live fills: one more WebSocket connection to Hyperliquid and a few public subscriptions, said before anything is switched on
  assert.match(text, /one more WebSocket connection to Hyperliquid, the host it already talks to, with a few public subscriptions to the fills of some of the traders \(4 by default\)/);
  assert.match(text, /names a trader's public address and nothing of yours/);
  assert.equal(CONSENT_POINTS.length, 5);
});

test("the switch in Setup says what it is in each state: off, on, on at the command line's word (locked), on a testnet desk, and a desk that has no switch", () => {
  const off = switchWords({ enabled: false, source: "off", restart_required: false });
  assert.deepEqual([off.on, off.locked, off.state, off.lock], [false, false, "Off", null]);
  assert.match(off.hint, /stats-data\.hyperliquid\.xyz/);
  assert.match(off.hint, /Off: KERF talks to Hyperliquid's API only/);
  const on = switchWords({ enabled: true, source: "config", restart_required: false });
  assert.deepEqual([on.on, on.locked, on.state], [true, false, "On · read-only"]);
  const cli = switchWords({ enabled: true, source: "cli", restart_required: false });
  assert.deepEqual([cli.on, cli.locked, cli.state], [true, true, "On · read-only"]);
  assert.match(cli.lock, /--allow-top-traders, and the command line wins/);
  assert.equal(switchWords({ enabled: true, source: "config", restart_required: false }, true).state, "On · not on testnet");
  const none = switchWords(null);
  assert.deepEqual([none.on, none.locked, none.state], [false, true, "Not in this desk"]);
});

test("the windows, the count and the numbers as the table writes them", () => {
  assert.deepEqual(TOP_WINDOWS.map((window) => [window.id, window.label]), [["day", "24H"], ["week", "7D"], ["month", "30D"], ["all_time", "ALL"]]);
  assert.equal(isTopWindow("week"), true);
  assert.equal(isTopWindow("year"), false);
  assert.equal(windowLabel("all_time"), "ALL");
  assert.equal(signedUsd(1_234_567), "+$1.2M");
  assert.equal(signedUsd(-640_000), "-$640.0K");
  assert.equal(signedUsd(0), "+$0");
  assert.equal(signedUsd(Number.NaN), "—");
  assert.equal(plainUsd(null), "—");
  assert.equal(plainUsd(2_100_000), "$2.1M");
  assert.deepEqual([roiWords(0.842), roiWords(0.125), roiWords(-0.032), roiWords(3.4)], ["+84.2%", "+12.5%", "-3.2%", "+340%"]);
  assert.deepEqual([leverageWords(10), leverageWords(3.5)], ["10x", "3.5x"]);
  assert.deepEqual([tagSize(12.4), tagSize(0.0831), tagSize(1250), tagSize(45_000), tagSize(2_500_000)], ["12.4", "0.083", "1250", "45.0K", "2.5M"].map((x) => (x === "1250" ? "1250" : x)));
  assert.equal(budgetLine(view().status), "20 traders · each read every 60 s · 40 of 1,200 weight a minute");
  assert.equal(budgetLine({ traders: 50, period_ms: 150_000, budget_per_min: 40, used_last_min: 40 }), "50 traders · each read every 2.5 min · 40 of 1,200 weight a minute");
  assert.equal(budgetLine({ traders: 1, period_ms: 60_000, budget_per_min: 40, used_last_min: 2 }), "1 trader · each read every 60 s · 40 of 1,200 weight a minute");
  assert.equal(budgetLine(view().status, true), "20 traders · every 60 s · 40 of 1,200/min", "a narrow card: fewer words");
  assert.equal(budgetLine(undefined), "");
  assert.equal(pausedFor({ paused_until: NOW + 29_500 }, NOW), 30);
  assert.equal(pausedFor({ paused_until: NOW - 1 }, NOW), 0);
  assert.equal(pausedFor({ paused_until: null }, NOW), 0);
});

test("a row: the person's own tag first, then the leaderboard's name or the short address; chips of the three largest positions and how many more; the read and its age", () => {
  assert.equal(traderName({ label: "Sapphire", name: "Sapphire", address: ADDRESS(1) }, { label: "my whale" }), "my whale");
  assert.equal(traderName({ label: "Sapphire", name: "Sapphire", address: ADDRESS(1) }, null), "Sapphire");
  assert.equal(traderName({ label: "0x0101..0101", name: null, address: ADDRESS(1) }, undefined), "0x0101..0101");
  const big = trader(1, { positions: ["BTC", "ETH", "HYPE", "SOL", "xyz:NVDA"].map((coin, i) => position(coin, (i % 2 ? -1 : 1) * 10, 100)), positions_total: 7 });
  const chips = positionChips(big);
  assert.deepEqual(chips.chips.map((chip) => [chip.coin, chip.side]), [["BTC", "long"], ["ETH", "short"], ["HYPE", "long"]]);
  assert.equal(chips.more, 4, "five sent, seven held: the rest is counted");
  assert.deepEqual(positionChips(trader(2)), { chips: [], more: 0 });
  assert.equal(readWords({ read_ms: null, stale: false, error: null }, NOW), "not read yet");
  assert.equal(readWords({ read_ms: NOW - 12_000, stale: false, error: null }, NOW), "12 s ago");
  assert.equal(readWords({ read_ms: NOW - 400_000, stale: true, error: null }, NOW), "7 min ago · stale");
  // the liquidation price and its distance from the mark
  assert.equal(Math.round(liqDistancePct(position("BTC", 1, 100, { mark_px: 100, liquidation_px: 80 })) * 10) / 10, -20);
  assert.equal(Math.round(liqDistancePct(position("BTC", -1, 100, { mark_px: 100, liquidation_px: 120 })) * 10) / 10, 20);
  assert.equal(liqDistancePct(position("BTC", 1, 100, { liquidation_px: null })), null);
  assert.equal(Math.round(liqDistancePct(position("BTC", 1, 100, { mark_px: null, liquidation_px: 90 }))), -10, "no mark: the entry stands in");
});

test("filters and sorts: on the selected market, one side, the rank (default), the result, the exposure, the size on the market; the rank breaks every tie", () => {
  const traders = [
    trader(1, { pnl: 900, exposure_usd: 5e5, positions: [position("BTC", 10, 100), position("ETH", -50, 10)], positions_total: 2 }),
    trader(2, { pnl: 1200, exposure_usd: 9e6, positions: [position("ETH", 400, 10)], positions_total: 1 }),
    trader(3, { pnl: 1200, exposure_usd: 1e6, positions: [position("BTC", -30, 100)], positions_total: 1 }),
    trader(4, { pnl: 100, exposure_usd: 0, positions: [], positions_total: 0 }),
  ];
  const ranks = (filters, coin = "BTC") => visibleTraders(traders, { ...DEFAULT_FILTERS, ...filters }, coin).map((t) => t.rank);
  assert.deepEqual(ranks({}), [1, 2, 3, 4], "rank order by default");
  assert.deepEqual(ranks({ sort: "pnl" }), [2, 3, 1, 4], "the best result first, the rank breaks the tie");
  assert.deepEqual(ranks({ sort: "exposure" }), [2, 3, 1, 4]);
  assert.deepEqual(ranks({ sort: "market" }), [3, 1, 2, 4], "the largest position on BTC first (3's 30 x 101 is worth most), then the rank");
  assert.deepEqual(ranks({ coin: "BTC" }), [1, 3], "only those with a position on the market");
  assert.deepEqual(ranks({ coin: "BTC", side: "short" }), [3]);
  assert.deepEqual(ranks({ coin: "ETH", side: "long" }), [2]);
  assert.deepEqual(ranks({ side: "short" }), [1, 3], "a side without a market: anyone who holds one on that side");
  assert.deepEqual(ranks({ coin: "SOL" }), []);
});

test("the changes: a badge for each kind, and an alert's rank is what links it to the trader", () => {
  assert.deepEqual(Object.keys(CHANGE_BADGES).sort(), ["closed", "flipped", "increased", "opened", "reduced"]);
  assert.deepEqual(Object.values(CHANGE_BADGES).map((badge) => badge.text), ["OPENED", "INCREASED", "REDUCED", "CLOSED", "FLIPPED"]);
  assert.equal(rankOfAlert("#3 BobbyBigSize opened LONG BTC 12.4 at 47,100"), 3);
  assert.equal(rankOfAlert("#12 0xf5d8..ad53 reduced SHORT BTC by 0.3129 to 6.6331 near 47,213"), 12);
  assert.equal(rankOfAlert("#50 x closed"), 50);
  for (const text of ["#51 x opened", "#0 x opened", "3 BobbyBigSize opened", "order #1005 filled", "0xab..cd (label) just traded: BUY", "#3", "#3x opened", ""]) assert.equal(rankOfAlert(text), null, text);
  // it is captioned as an X-Ray alert, with or without the signal sound, and an ordinary notice still is not
  const markets = new Map([["BTC", { name: "BTC" }]]);
  const title = (extra) => alertToast({ level: "info", coin: "BTC", t_ms: NOW, ...extra }, markets).title;
  assert.match(title({ message: "#3 BobbyBigSize opened LONG BTC 12.4 at 47,100" }), /^Top traders · BTC · /);
  assert.match(title({ message: "#3 BobbyBigSize opened LONG BTC 12.4 at 47,100", sound: "signal" }), /^Top traders · BTC · /);
  assert.match(title({ message: "0xab..cd (label) just traded: BUY 12 BTC", sound: "signal" }), /^X-Ray · BTC · /);
  assert.match(title({ message: "something else" }), /^Notice · BTC · /);
  assert.match(title({ message: "#3 x opened", level: "critical" }), /^Alert · BTC · /);
});

test("the chart's lines: an entry and a liquidation line per mark of the market on screen, at most ten ranks, lines within 5 bps one line that says how many, stale kept faint", () => {
  const marks = Array.from({ length: 14 }, (_, i) => mark(i + 1, i % 2 ? "short" : "long", 47_000 + i * 100, i % 2 ? 52_000 + i * 100 : 41_000 + i * 100));
  const v = view({ marks });
  const lines = chartLines(v, "BTC");
  assert.equal(lines.filter((line) => line.kind === "entry").length, MARKS_MAX_RANKS, "the ten best ranks");
  assert.equal(lines.filter((line) => line.kind === "liq").length, MARKS_MAX_RANKS);
  assert.deepEqual(lines.filter((line) => line.kind === "entry").map((line) => line.marks[0].rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(lines.find((line) => line.kind === "entry" && line.marks[0].rank === 1).text, "#1 Trader1 L 12.4");
  assert.equal(lines.find((line) => line.kind === "liq" && line.marks[0].rank === 2).text, "liq #2");
  assert.equal(lines.find((line) => line.kind === "entry" && line.marks[0].rank === 2).side, "short");
  // a view of another market has none, nor a state with nothing to show
  assert.deepEqual(chartLines(v, "ETH"), []);
  assert.deepEqual(chartLines({ ...v, state: "off" }, "BTC"), []);
  assert.deepEqual(chartLines({ ...v, state: "loading" }, "BTC"), []);
  assert.deepEqual(chartLines({ ...v, state: "no_data" }, "BTC"), []);
  assert.equal(chartLines({ ...v, state: "stale" }, "BTC").length, lines.length, "a stale ranking is still drawn");
  assert.deepEqual(chartLines(null, "BTC"), []);
  // near lines are one: #3 +2
  const close = view({ marks: [mark(3, "long", 47_100, 40_000), mark(5, "long", 47_102, 40_500), mark(8, "short", 47_100.5, null)] });
  const merged = chartLines(close, "BTC");
  const entry = merged.filter((line) => line.kind === "entry");
  assert.equal(entry.length, 1);
  assert.equal(entry[0].text, "#3 Trader3 L 4.1 +2");
  assert.deepEqual(entry[0].marks.map((m) => m.rank), [3, 5, 8]);
  assert.equal(merged.filter((line) => line.kind === "liq").length, 2, "their liquidation prices are 1.2 % apart: two lines; the mark with none has none");
  // 5 bps is the limit
  assert.equal(chartLines(view({ marks: [mark(1, "long", 10_000, null), mark(2, "long", 10_004, null)] }), "BTC").length, 1);
  assert.equal(chartLines(view({ marks: [mark(1, "long", 10_000, null), mark(2, "long", 10_006, null)] }), "BTC").length, 2);
  // the name goes through the namer (the person's own tag), is cut at 14, and a stale read is faint
  const named = chartLines(view({ marks: [mark(1, "long", 47_000, null, { stale: true, label: "A very long leaderboard name indeed" })] }), "BTC", (m) => m.label);
  assert.equal(named[0].text, "#1 A very long l… L 12.4");
  assert.equal(named[0].stale, true);
  assert.equal(chartLines(view({ marks: [mark(1, "long", 47_000, null)] }), "BTC", () => "my whale")[0].names[0], "my whale");
  // no entry price, no line
  assert.deepEqual(chartLines(view({ marks: [mark(1, "long", 0, null), mark(2, "long", Number.NaN, null)] }), "BTC"), []);
  // the tooltip of a line
  const tip = lineTip(entry[0], (px) => px.toFixed(1), NOW);
  assert.equal(tip[0], "#3 Trader3 · LONG 4.1");
  assert.match(tip[1], /^entry 47100\.0 · liq 40000\.0 · 10x$/);
  assert.match(tip[2], /^unrealized \+\$4\.5K · read 10 s ago$/);
  assert.equal(lineTip(chartLines(view({ marks: Array.from({ length: 6 }, (_, i) => mark(i + 1, "long", 47_000 + i * 0.1, null)) }), "BTC")[0], (px) => String(px), NOW).at(-1), "+2 more on this line");
});

test("why the Top overlay shows nothing, one line each", () => {
  assert.match(topReason(null, "BTC", 0), /waiting for the desk/);
  assert.match(topReason(view({ state: "off" }), "BTC", 0), /switched off \(Setup, Feeds & MCP, or the Top view of X-Ray\)/);
  assert.match(topReason(view({ state: "unavailable" }), "BTC", 0), /not on testnet/);
  assert.match(topReason(view({ state: "loading" }), "BTC", 0), /reading the leaderboard/);
  assert.match(topReason(view({ state: "no_data", reason: "the leaderboard host could not be reached" }), "BTC", 0), /no data \(the leaderboard host could not be reached\)/);
  assert.match(topReason(view({ coin: "ETH" }), "BTC", 0), /selected market only \(ETH\)/);
  assert.match(topReason(view(), "BTC", 0), /none of the followed traders holds a position on this market/);
  assert.equal(topReason(view(), "BTC", 3), null);
  assert.match(topReason(view({ state: "stale" }), "BTC", 3), /the ranking is old/);
});

test("the Top overlay of the chart is off by default, one of the overlays, read leniently, and has its words", () => {
  assert.ok(OVERLAY_IDS.includes("top"));
  assert.equal(DEFAULT_OVERLAYS.top.on, false);
  assert.equal(parseOverlays(null).top.on, false);
  assert.equal(parseOverlays(JSON.stringify({ v: 1, top: { on: true } })).top.on, true);
  assert.equal(parseOverlays(JSON.stringify({ v: 1, top: { on: "yes" } })).top.on, false, "a value of the wrong kind is the default");
  assert.equal(parseOverlays(JSON.stringify({ v: 1, walls: { on: true } })).top.on, false, "an older profile has no Top and gets it off");
  assert.equal(toggled(DEFAULT_OVERLAYS, "top").top.on, true);
  assert.equal(OVERLAY_INFO.top.label, "Top");
  assert.match(OVERLAY_INFO.top.title, /entry price.*liquidation price.*rank and name/);
  assert.match(OVERLAY_INFO.top.title, /asks first/);
});

// ---- live fills

test("the number of live streams: nine choices, 0 in words; a pick above the default is warned about with the sentence the desk will use, worked out from the desk's own accounts", () => {
  const options = liveStreamOptions();
  assert.deepEqual(options.map((o) => o.value), ["0", "1", "2", "3", "4", "5", "6", "7", "8"]);
  assert.deepEqual(options.map((o) => o.label), [LIVE_STREAMS_NONE, "1", "2", "3", "4", "5", "6", "7", "8"]);
  assert.equal(LIVE_STREAMS_NONE, "none: every trader is read once a minute");
  assert.deepEqual([LIVE_MAX.min, LIVE_MAX.max, LIVE_MAX.normal, LIVE_MAX.warnFrom, LIVE_ALLOWANCE], [0, 8, 4, 5, 10]);
  assert.equal(LIVE_STREAMS_HELP, "Hyperliquid allows 10 streamed accounts per IP address. Your desk's own account uses one; other programs on the same address share the rest.");
  // the table of docs/api-spec.md 3.31 and of crates/hl-engines/src/toptraders_live_tests.rs, columns 0 to 3 accounts: what is left for other programs at 5 to 8
  const left = { 5: [5, 4, 3, 2], 6: [4, 3, 2, 1], 7: [3, 2, 1, 1], 8: [2, 1, 1, 1] };
  for (const [pick, row] of Object.entries(left)) {
    for (const [users, n] of row.entries()) {
      const want = `Other programs on this IP address will have ${n} streamed account${n === 1 ? "" : "s"} left.`;
      assert.equal(pickWarning(users, Number(pick)), want, `${pick} streams, ${users} desk accounts`);
    }
  }
  // the streams of the same table (7 with three accounts is 6), never negative
  assert.deepEqual([streamsFor(0, 8), streamsFor(1, 8), streamsFor(2, 8), streamsFor(3, 8), streamsFor(3, 7), streamsFor(3, 5), streamsFor(9, 8), streamsFor(12, 8)], [8, 8, 7, 6, 6, 5, 0, 0]);
  // at the default and below nothing is said: at least three places stay free
  for (const pick of [0, 1, 2, 3, 4]) assert.equal(pickWarning(1, pick), null);
  // the setting as the view says it: a desk older than live fills says nothing and means the default
  assert.deepEqual([liveMaxOf(undefined), liveMaxOf({}), liveMaxOf({ live_max: 7 }), liveFillsOf(undefined), liveFillsOf({}), liveFillsOf({ live_fills: false })], [4, 4, 7, true, true, false]);
});

test("the badge of the status line has a word and a tone for every state of the streams, and a trader that is followed live says so with the age of its last message", () => {
  assert.deepEqual(["off", "idle", "connecting", "on", "fallback", "unavailable"].map((state) => liveBadge(state).label), ["OFF", "IDLE", "CONNECTING", "LIVE", "FALLBACK", "UNAVAILABLE"]);
  assert.deepEqual(["on", "fallback", "idle"].map((state) => liveBadge(state).tone), ["live", "warn", "quiet"]);
  for (const state of ["off", "idle", "connecting", "on", "fallback", "unavailable"]) assert.ok(liveBadge(state).title.length > 30, "each badge explains itself");
  // a polled trader has no mark; a streamed one has LIVE and the age of the last stream message, and its tooltip the last read
  assert.equal(liveMark(trader(1), NOW), null);
  assert.equal(liveMark(trader(1, { live: false, live_ms: null }), NOW), null);
  const streamed = liveMark(trader(1, { live: true, live_ms: NOW - 3_000, read_ms: NOW - 40_000 }), NOW);
  assert.equal(streamed.text, "LIVE 3 s");
  assert.match(streamed.title, /last message 3 s ago/);
  assert.match(streamed.title, /last read 40 s ago/);
  assert.equal(liveMark(trader(1, { live: true, live_ms: null }), NOW).text, "LIVE");
  assert.match(liveMark(trader(1, { live: true, live_ms: null }), NOW).title, /no message yet/);
});

test("a change from a fill shows the exchange's own words, the time of the fill and how many fills it sums; a change between two reads has no such line", () => {
  const clock = (ms) => `t${ms - NOW}`;
  assert.equal(fillLine({ source: "fill", dir: "Open Long", fill_time_ms: NOW - 400, fills: 3, closed_pnl: 0 }, clock), "Open Long · fill t-400 · 3 fills");
  assert.equal(fillLine({ source: "fill", dir: "Close Short", fill_time_ms: NOW, fills: 1, closed_pnl: 1250 }, clock), "Close Short · fill t0 · 1 fill · realised +$1.3K");
  assert.equal(fillLine({ source: "fill", dir: "Long > Short", fill_time_ms: NOW, fills: 2, closed_pnl: -50_000 }, clock), "Long > Short · fill t0 · 2 fills · realised -$50.0K");
  assert.equal(fillLine({ source: "fill", dir: null, fill_time_ms: null, fills: null, closed_pnl: null }, clock), "live fill");
  assert.equal(fillLine({ source: "poll", dir: null, fill_time_ms: null, fills: null, closed_pnl: null }, clock), null);
  assert.equal(fillLine({}, clock), null, "an event of a desk older than live fills");
});

test("the live part of the view is kept like the rest: a heartbeat does not redraw it, and a desk without it reads as none", () => {
  const live = { enabled: true, state: "on", reason: null, summary: "4 of 4 live (the setting); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 5.", streams: 4, acked: 4, max: 8, max_setting: 4, room: 4, others_left: 5, warning: null, allowance: 10, reserve: 3, desk_users: 1, desk_connections: 3, used: 5, connection_open: true, connected: true, last_rx_ms: NOW, retry_at_ms: null, dropped: 0 };
  const first = mergeTopTraders(null, JSON.parse(JSON.stringify(view({ live }))));
  const beat = mergeTopTraders(first, JSON.parse(JSON.stringify(view({ live, at_ms: NOW + 10_000 }))));
  assert.equal(beat.live, first.live, "the same object");
  const changed = mergeTopTraders(first, JSON.parse(JSON.stringify(view({ live: { ...live, warning: "Other programs on this IP address will have 2 streamed accounts left.", max_setting: 7 } }))));
  assert.notEqual(changed.live, first.live);
  assert.equal(changed.live.warning, "Other programs on this IP address will have 2 streamed accounts left.");
  assert.equal(mergeTopTraders(null, view()).live, null, "a desk older than live fills: none");
  assert.equal(mergeTopTraders(first, view({ live: null })).live, null, "switched off: none");
});
