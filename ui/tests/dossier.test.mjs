// The dossier of an account in X-Ray, its pure parts: the lenient read of the desk's answer, the polling
// schedule (every 1.5 s, at most 40 times, while a part is being read), the words of every state, the
// positions by size with the liquidation scale of each (the track from the liquidation price to the entry with
// the mark on it, its distance in percent and in price, amber under 10 %, red under 3 %, none without a price),
// the trades and what X-Ray saw, and what the watch and alert buttons send.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALERT_TITLE,
  DEFAULT_BUDGET_PER_MIN,
  LABEL_MAX,
  LIQ_AMBER_PCT,
  LIQ_RED_PCT,
  NO_POSITION_LINE,
  POLL_MAX,
  POLL_MS,
  SIMULATED_NOTE,
  WATCH_TITLE,
  ageText,
  alertArmedToast,
  alertBody,
  buttonTexts,
  cleanLabel,
  costLine,
  dexErrors,
  exactPx,
  fillDir,
  fillViews,
  fillsLine,
  gapPx,
  headerName,
  isBusy,
  liqScale,
  liqView,
  moreLine,
  nextPoll,
  noLiqText,
  pollGaveUp,
  positionViews,
  readAnswer,
  seenViews,
  shortAge,
  sortPositions,
  statusLine,
  totalParts,
  waitSeconds,
  watchBody,
  watchToast,
} from "../src/dossier.ts";

const ADDRESS = "0x00000000000000000000000000000000000000a1";

const position = (extra = {}) => ({
  coin: "BTC",
  name: "BTC",
  dex: "",
  side: "long",
  szi: 0.5,
  entry_px: 60_000,
  mark_px: 62_000,
  value_usd: 31_000,
  unrealized_pnl: 1_000,
  leverage: 10,
  cross: true,
  liquidation_px: 55_000,
  liq_distance_pct: -11.29,
  ...extra,
});

const fill = (extra = {}) => ({ t_ms: 1_795_800_000_000, coin: "ETH", name: "ETH", side: "buy", dir: "Open Long", px: 3000, sz: 2, usd: 6000, closed_pnl: 0, fee: 1.2, taker: true, ...extra });

const dossier = (extra = {}) => ({
  address: ADDRESS,
  short: "0x0000..00a1",
  label: null,
  kind: "wallet",
  vault: null,
  watched: false,
  alert_next: false,
  fetched_ms: 1_795_800_000_000,
  age_ms: 12_000,
  account_value: 1_200_000,
  positions: [position()],
  totals: { long_usd: 31_000, short_usd: 0, net_usd: 31_000, unrealized_pnl: 1_000, positions: 1 },
  nearest_liq: { coin: "BTC", name: "BTC", distance_pct: -11.29 },
  dexs: [""],
  fills: { state: "ready", error: null, rows: [fill()], more: false, window_h: 24 },
  seen: [],
  errors: [],
  weight: 62,
  ...extra,
});

const answer = (extra = {}) => ({ address: ADDRESS, state: "ready", retry_ms: null, errors: [], budget: { per_min: 240, ttl_ms: 60_000 }, dossier: dossier(), ...extra });

test("the answer is read leniently: a damaged part is empty, an unknown state is no answer, nothing throws", () => {
  const read = readAnswer(answer());
  assert.equal(read.state, "ready");
  assert.equal(read.dossier.positions[0].coin, "BTC");
  assert.equal(read.dossier.fills.rows.length, 1);
  assert.equal(read.budget.per_min, 240);
  // what the push adds is dropped, what is missing is empty
  const bare = readAnswer({ t: "dossier", address: ADDRESS, state: "none", dossier: null });
  assert.deepEqual(bare, { address: ADDRESS, state: "none", retry_ms: null, errors: [], budget: { per_min: DEFAULT_BUDGET_PER_MIN, ttl_ms: 60_000 }, dossier: null });
  for (const damaged of [null, undefined, 0, "x", [], {}, { address: ADDRESS }, { address: ADDRESS, state: "weird" }, { state: "ready" }]) assert.equal(readAnswer(damaged), null, JSON.stringify(damaged));
  const hurt = readAnswer({ address: ADDRESS, state: "ready", dossier: { address: ADDRESS, positions: [null, 3, { coin: "ETH", szi: "x" }, { coin: "SOL", szi: -2, value_usd: -50 }], fills: { state: "odd", rows: "no" }, seen: [{}], totals: [] } });
  assert.equal(hurt.dossier.positions.length, 2, "an item that is not a position is dropped");
  assert.equal(hurt.dossier.positions[1].side, "short", "the side follows the size when it is not said");
  assert.equal(hurt.dossier.positions[1].value_usd, 50, "a value is the absolute one");
  assert.equal(hurt.dossier.fills.state, "loading", "an unknown state of a part is not 'ready'");
  assert.deepEqual(hurt.dossier.fills.rows, []);
  assert.deepEqual(hurt.dossier.seen, []);
  assert.equal(hurt.dossier.totals.positions, 2);
  assert.equal(hurt.dossier.kind, "wallet");
});

test("while a part is being read the dossier is asked for every 1.5 s, at most 40 times", () => {
  assert.equal(POLL_MS, 1500);
  assert.equal(POLL_MAX, 40);
  const states = (positions, fills) => answer({ state: positions, dossier: dossier({ fills: { ...dossier().fills, state: fills } }) });
  for (const busy of [answer({ state: "loading", dossier: null }), answer({ state: "waiting", dossier: null, retry_ms: 3000 }), states("ready", "loading"), states("ready", "waiting"), states("loading", "ready")]) {
    assert.equal(isBusy(busy), true);
    assert.equal(nextPoll(busy, 0), 1500);
    assert.equal(nextPoll(busy, 39), 1500, "the 40th ask is still made");
    assert.equal(nextPoll(busy, 40), null, "and then it stops");
    assert.equal(pollGaveUp(busy, 40), true);
    assert.equal(pollGaveUp(busy, 12), false);
  }
  for (const done of [answer(), states("ready", "failed"), answer({ state: "failed", dossier: null }), answer({ state: "none", dossier: null }), null]) {
    assert.equal(isBusy(done), false);
    assert.equal(nextPoll(done, 0), null, "a read that is over is not asked again");
    assert.equal(pollGaveUp(done, 99), false);
  }
});

test("every state has its words: asking, waiting with the seconds, reading, failed with the reasons, none, and the end of the tries", () => {
  assert.deepEqual(statusLine(null, 0), { tone: "busy", text: "Asking the desk..." });
  assert.equal(statusLine(answer(), 0), null, "a read dossier says nothing");
  assert.deepEqual(statusLine(answer({ state: "loading", dossier: null }), 1), { tone: "busy", text: "Reading the positions from Hyperliquid..." });
  assert.equal(statusLine(answer({ state: "waiting", dossier: null, retry_ms: 3200 }), 1).text, "Waiting for room in X-Ray's request budget, about 4 s.");
  assert.equal(statusLine(answer({ state: "waiting", dossier: null, retry_ms: 0 }), 1).text, "Waiting for room in X-Ray's request budget, about 1 s.", "never 'about 0 s'");
  assert.equal(statusLine(answer({ state: "waiting", dossier: null, retry_ms: null }), 1).text, "Waiting for room in X-Ray's request budget.");
  assert.deepEqual(statusLine(answer({ state: "failed", dossier: null, errors: ["main: Hyperliquid answered 429"] }), 1), { tone: "error", text: "The positions could not be read: main: Hyperliquid answered 429" });
  assert.match(statusLine(answer({ state: "failed", dossier: null }), 1).text, /no answer from Hyperliquid$/);
  assert.match(statusLine(answer({ state: "none", dossier: null }), 1).text, /^The desk keeps no dossier of this account: press Refresh/);
  const stuck = statusLine(answer({ state: "loading", dossier: null }), 40);
  assert.equal(stuck.tone, "idle");
  assert.match(stuck.text, /^Still not read after 40 tries: press Refresh/);
  assert.equal(waitSeconds(null), null);
  assert.equal(waitSeconds(1), 1);
  assert.equal(waitSeconds(1001), 2);
});

test("the age of a read, the name of the account and the simulated note", () => {
  assert.equal(ageText(12_000), "read 12 s ago");
  assert.equal(ageText(0), "read 0 s ago");
  assert.equal(ageText(-5000), "read 0 s ago", "never a negative age");
  assert.equal(ageText(89_000), "read 89 s ago");
  assert.equal(ageText(180_000), "read 3 min ago");
  assert.equal(ageText(3 * 3_600_000), "read 3 h ago");
  // the Refresh button's own, in the fewest characters
  assert.equal(shortAge(12_000), "12 s");
  assert.equal(shortAge(0), "0 s");
  assert.equal(shortAge(-5000), "0 s");
  assert.equal(shortAge(89_000), "89 s");
  assert.equal(shortAge(180_000), "3 min");
  assert.equal(shortAge(89 * 60_000), "89 min");
  assert.equal(shortAge(3 * 3_600_000), "3 h");
  assert.equal(headerName({ label: "Desk whale", short: "0xab..cd" }), "Desk whale");
  assert.equal(headerName({ label: null, short: "0xab..cd" }), "0xab..cd");
  assert.equal(SIMULATED_NOTE, "simulated account");
});

test("the positions are sorted by size, the largest first, and each says what the account holds", () => {
  const rows = [position({ coin: "ETH", name: "ETH", value_usd: 2_000, szi: -1, side: "short", unrealized_pnl: -12.5 }), position({ coin: "BTC", value_usd: 31_000 }), position({ coin: "SOL", name: "SOL", value_usd: 2_000, szi: 40 }), position({ coin: "HYPE", name: "HYPE", value_usd: 90_000, szi: 3000 })];
  assert.deepEqual(sortPositions(rows).map((p) => p.coin), ["HYPE", "BTC", "ETH", "SOL"], "a tie is by name");
  assert.deepEqual(rows.map((p) => p.coin), ["ETH", "BTC", "SOL", "HYPE"], "the list given is not changed");
  const views = positionViews(rows, "ETH");
  assert.deepEqual(views.map((v) => v.name), ["HYPE", "BTC", "ETH", "SOL"]);
  const eth = views.find((v) => v.coin === "ETH");
  assert.equal(eth.side, "SHORT");
  assert.equal(eth.long, false);
  assert.equal(eth.selected, true);
  assert.equal(views.filter((v) => v.selected).length, 1, "only the selected market is marked");
  assert.equal(eth.upnlText, "-$12.50");
  assert.equal(eth.leverage, "10x cross");
  const btc = views.find((v) => v.coin === "BTC");
  assert.equal(btc.sizeUsd, "$31,000");
  assert.equal(btc.entry, "60,000.0");
  assert.equal(btc.upnlText, "+$1,000");
  assert.equal(positionViews([position({ cross: false, leverage: 7.5 })], null)[0].leverage, "7.5x isolated");
  assert.equal(positionViews(rows, null).some((v) => v.selected), false);
  assert.equal(positionViews([], "ETH").length, 0);
});

const near = (extra) => position({ side: "long", entry_px: 100, mark_px: 100, liquidation_px: 80, liq_distance_pct: -20, cross: false, ...extra });

test("the liquidation scale of a long: the track starts at the liquidation price, the entry and the mark stand on it by the price they have left", () => {
  // entry 100, mark 110, liquidation 80: 20 below the entry, 30 below the mark; the end of the track is the mark
  const scale = liqScale(near({ mark_px: 110, liq_distance_pct: -27.27 }));
  assert.equal(scale.tone, "ok");
  assert.ok(Math.abs(scale.entryAt - 20 / 30) < 1e-12 && scale.markAt === 1);
  assert.equal(scale.breached, false);
  assert.equal(scale.awayPct, 27.27);
  assert.equal(scale.awayPx, 30);
  // the mark under the entry: the entry is the end of the track
  const down = liqScale(near({ mark_px: 90, liq_distance_pct: -11.11 }));
  assert.equal(down.entryAt, 1);
  assert.ok(Math.abs(down.markAt - 0.5) < 1e-12);
  assert.equal(down.awayPx, 10);
  // the mark on the entry: both at the end
  const level = liqScale(near({}));
  assert.deepEqual([level.entryAt, level.markAt], [1, 1]);
});

test("the liquidation scale of a short reads the same way: the nearer the mark is to the start, the nearer the liquidation", () => {
  // short from 100, liquidation at 120, mark 95: 20 above the entry, 25 above the mark
  const scale = liqScale(position({ side: "short", szi: -1, entry_px: 100, mark_px: 95, liquidation_px: 120, liq_distance_pct: 26.3 }));
  assert.ok(Math.abs(scale.entryAt - 20 / 25) < 1e-12 && scale.markAt === 1);
  assert.equal(scale.awayPx, 25);
  // the mark above the entry: closer to the liquidation
  const up = liqScale(position({ side: "short", szi: -1, entry_px: 100, mark_px: 115, liquidation_px: 120, liq_distance_pct: 4.35 }));
  assert.equal(up.entryAt, 1);
  assert.ok(Math.abs(up.markAt - 5 / 20) < 1e-12);
  assert.equal(up.awayPx, 5);
  // a long and a short that are the same distance from their liquidation price have the same track
  const long = liqScale(near({ mark_px: 90, liq_distance_pct: -11.11 }));
  const short = liqScale(position({ side: "short", szi: -1, entry_px: 100, mark_px: 110, liquidation_px: 120, liq_distance_pct: 9.09 }));
  assert.ok(Math.abs(short.markAt - 0.5) < 1e-12 && short.entryAt === 1 && long.entryAt === short.entryAt);
});

test("a mark beyond the entry stretches the track; a mark at the liquidation price or past it is a breach; numbers that are missing leave the marker off", () => {
  // far beyond the entry (a position deep in profit): the entry is a tick part of the way along, the mark at the end
  const profit = liqScale(near({ mark_px: 200, liq_distance_pct: -60 }));
  assert.equal(profit.markAt, 1);
  assert.ok(Math.abs(profit.entryAt - 20 / 120) < 1e-12);
  // at the liquidation price: the mark is at the start and the position is "at liq"
  const at = liqScale(near({ mark_px: 80, liq_distance_pct: 0 }));
  assert.deepEqual([at.breached, at.markAt, at.tone, at.awayPct, at.awayPx], [true, 0, "red", 0, 0]);
  // past it (a stale read): the same, never a negative distance
  const past = liqScale(near({ mark_px: 75, liq_distance_pct: 6.7 }));
  assert.deepEqual([past.breached, past.markAt, past.tone, past.awayPct, past.awayPx], [true, 0, "red", 0, 0]);
  // a short past its liquidation price
  const shortPast = liqScale(position({ side: "short", szi: -1, entry_px: 100, mark_px: 125, liquidation_px: 120, liq_distance_pct: -4 }));
  assert.deepEqual([shortPast.breached, shortPast.markAt, shortPast.awayPx], [true, 0, 0]);
  // no mark: the entry alone is on the track (as its end), no marker, no distance of its own
  const noMark = liqScale(near({ mark_px: null, liq_distance_pct: null }));
  assert.deepEqual([noMark.entryAt, noMark.markAt, noMark.awayPct, noMark.awayPx, noMark.tone], [1, null, null, null, "ok"]);
  // no entry: the mark alone, at the end
  const noEntry = liqScale(near({ entry_px: null, mark_px: 90, liq_distance_pct: -11.11 }));
  assert.deepEqual([noEntry.entryAt, noEntry.markAt], [null, 1]);
  // neither: a track with no marker on it
  const neither = liqScale(near({ entry_px: null, mark_px: null, liq_distance_pct: null }));
  assert.deepEqual([neither.entryAt, neither.markAt], [null, null]);
  // the distance the desk gives is the one shown; without it the distance is worked out from the mark
  assert.equal(liqScale(near({ mark_px: 90, liq_distance_pct: null })).awayPct.toFixed(4), "11.1111");
  // the liquidation price on the entry (a track of no length): the markers sit at the start
  const flat = liqScale(near({ entry_px: 80, mark_px: 80, liq_distance_pct: null }));
  assert.deepEqual([flat.entryAt, flat.markAt], [0, 0]);
});

test("no liquidation price, no track: 'none' for a missing, zero, negative or broken price", () => {
  for (const liquidation_px of [null, undefined, 0, -3, Number.NaN, Infinity, "55"]) {
    const scale = liqScale(near({ liquidation_px }));
    assert.deepEqual([scale.tone, scale.entryAt, scale.markAt, scale.awayPct, scale.awayPx, scale.breached], ["none", null, null, null, null, false], String(liquidation_px));
  }
});

test("how close it is: far is quiet, under 10 % is amber, under 3 % is red; the limits themselves are not 'under'", () => {
  assert.equal(LIQ_AMBER_PCT, 10);
  assert.equal(LIQ_RED_PCT, 3);
  const at = (distance) => liqScale(near({ mark_px: 100, liq_distance_pct: distance })).tone;
  assert.equal(at(-12.4), "ok");
  assert.equal(at(-10), "ok");
  assert.equal(at(-9.99), "amber");
  assert.equal(at(-3), "amber");
  assert.equal(at(-2.99), "red");
  assert.equal(at(2.99), "red", "the distance of a short is read the same way");
  assert.equal(at(0.1), "red");
  assert.equal(at(25), "ok");
});

test("the distance in price keeps four significant figures: '8,410', '3.512', '0.04512'", () => {
  assert.equal(gapPx(8410.2), "8,410");
  assert.equal(gapPx(271.3), "271.3");
  assert.equal(gapPx(49.51), "49.51");
  assert.equal(gapPx(3.5124), "3.512");
  assert.equal(gapPx(0.045123), "0.04512");
  assert.equal(gapPx(0.0000012345), "0.00000123", "at most eight decimals");
  assert.equal(gapPx(0), "0");
  assert.equal(gapPx(null), "—");
  assert.equal(gapPx(Number.NaN), "—");
});

test("the liquidation of a position in words: the exact price, the signed distance, how far in percent and in price", () => {
  const at = (distance, extra = {}) => liqView(position({ liquidation_px: 55_000, liq_distance_pct: distance, side: "long", mark_px: 62_000, entry_px: 60_000, ...extra }));
  assert.equal(at(-12.4).tone, "ok");
  assert.equal(at(-12.4).distance, "-12.4%");
  assert.equal(at(-12.4).px, "55,000.0");
  assert.equal(at(-12.4).away, "12.4% to liq");
  assert.equal(at(-12.4).gap, "7,000", "the mark's distance from the liquidation price, in price");
  assert.match(at(-12.4).title, /^liquidated at 55,000\.0: 12\.4% below the mark \(7,000 in price\)$/);
  assert.equal(at(25, { side: "short", liquidation_px: 70_000, mark_px: 56_000 }).distance, "+25.0%");
  assert.match(at(25, { side: "short", liquidation_px: 70_000, mark_px: 56_000 }).title, /25\.0% above the mark/);
  assert.match(at(-8).title, /8\.0% below the mark .* - close$/);
  assert.match(at(-2).title, / - very close$/);
  // a breach says so, with no distance
  const breach = at(0, { mark_px: 54_000 });
  assert.deepEqual([breach.tone, breach.away, breach.gap], ["red", "past liq", ""]);
  assert.equal(at(0, { mark_px: 55_000 }).away, "at liq");
  // a price without a mark: the price is shown, the distance is not made up
  const unknown = liqView(position({ liquidation_px: 55_000.5, liq_distance_pct: null, side: "long", mark_px: null }));
  assert.deepEqual([unknown.tone, unknown.distance, unknown.away, unknown.gap], ["ok", "—", "", ""]);
  assert.equal(exactPx(0.000012345678), "0.00001235");
  assert.equal(exactPx(1.234567), "1.23457");
  assert.equal(exactPx(null), "—");
  assert.equal(exactPx(0), "0");
});

test("a position without a liquidation price says why instead of drawing an empty bar", () => {
  assert.equal(noLiqText(true, false), "no liq (cross, well covered)");
  assert.equal(noLiqText(false, false), "no liq price given");
  assert.equal(noLiqText(true, true), "no liq (the vault's net book)");
  const cross = liqView(position({ liquidation_px: null, liq_distance_pct: null, side: "short", cross: true }));
  assert.deepEqual([cross.tone, cross.px, cross.distance, cross.away, cross.gap, cross.none], ["none", "none", "", "", "", "no liq (cross, well covered)"]);
  assert.equal([cross.entryAt, cross.markAt].every((at) => at === null), true, "no track to draw");
  assert.match(cross.title, /gives no liquidation price/);
  assert.equal(liqView(position({ liquidation_px: null, liq_distance_pct: null, cross: false })).none, "no liq price given");
  const vault = liqView(position({ liquidation_px: null, liq_distance_pct: null }), true);
  assert.equal(vault.none, "no liq (the vault's net book)");
  assert.match(vault.title, /net of its members' positions/);
  // the views of a card carry the vault's words down to each of its lines
  const views = positionViews([position({ liquidation_px: null, liq_distance_pct: null })], null, true);
  assert.equal(views[0].liq.none, "no liq (the vault's net book)");
  assert.equal(positionViews([position()], null)[0].liq.tone, "ok");
});

test("an account with nothing open says so in one line", () => {
  assert.equal(NO_POSITION_LINE, "No open perp position on any dex");
  assert.equal(positionViews([], null).length, 0);
});

test("the totals line: long, short, net and unrealized P&L, each with its colour", () => {
  const parts = totalParts({ long_usd: 12_400_000, short_usd: 3_100_000, net_usd: 9_300_000, unrealized_pnl: -120_000, positions: 4 });
  assert.deepEqual(parts.map((p) => `${p.label} ${p.value}`), ["Long $12.4M", "Short $3.1M", "Net +$9.3M", "uPnL -$120.0K"]);
  assert.deepEqual(parts.map((p) => p.tone), ["bid", "ask", "bid", "ask"]);
  const flat = totalParts({ long_usd: 0, short_usd: 0, net_usd: 0, unrealized_pnl: 0, positions: 0 });
  assert.deepEqual(flat.map((p) => p.value), ["$0", "$0", "$0", "$0"], "nothing held is not a sign");
  assert.deepEqual(flat.slice(2).map((p) => p.tone), ["dim", "dim"]);
});

test("the trades say their own read: waiting with the seconds, loading, failed, empty, and 'more in the last 24 h'", () => {
  const part = (extra = {}) => ({ state: "ready", error: null, rows: [fill()], more: false, window_h: 24, ...extra });
  assert.deepEqual(fillsLine(part({ state: "waiting", rows: [] }), 4200), { kind: "waiting", text: "waiting for API budget, about 5 s" });
  assert.equal(fillsLine(part({ state: "waiting", rows: [] }), null).text, "waiting for API budget");
  assert.equal(fillsLine(part({ state: "loading", rows: [] }), null).kind, "loading");
  assert.match(fillsLine(part({ state: "loading", rows: [] }), null).text, /last 24 h/);
  assert.deepEqual(fillsLine(part({ state: "failed", error: "Hyperliquid answered 429", rows: [] }), null), { kind: "failed", text: "trades not read: Hyperliquid answered 429" });
  assert.equal(fillsLine(part({ rows: [] }), null).kind, "empty");
  assert.deepEqual(fillsLine(part(), null), { kind: "ready", text: "" });
  assert.equal(moreLine(part({ more: true })), "more in the last 24 h");
  assert.equal(moreLine(part()), null);
  assert.equal(moreLine(part({ more: true, window_h: 6 })), "more in the last 6 h");
});

test("a trade says when, what, at which price, how large and what it realized", () => {
  const views = fillViews([fill({ closed_pnl: 0 }), fill({ side: "sell", dir: "Close Long", closed_pnl: 250.5, usd: 6100, px: 3050 }), fill({ side: "sell", dir: "Close Long", closed_pnl: -1234.5 }), fill({ closed_pnl: null, dir: "" })]);
  assert.equal(views.length, 4);
  assert.match(views[0].time, /^\d\d:\d\d$/, "hours and minutes");
  assert.match(views[0].title, /^\d\d:\d\d:\d\d Open Long/, "the seconds are in the tooltip");
  assert.equal(views[0].pnl, "—", "an opening realized nothing");
  assert.equal(views[0].pnlTone, "dim");
  assert.deepEqual([views[1].pnl, views[1].pnlTone, views[1].buy], ["+$250.50", "bid", false]);
  assert.deepEqual([views[2].pnl, views[2].pnlTone], ["-$1.2K", "ask"]);
  assert.equal(fillViews([fill({ closed_pnl: -410.73 })])[0].pnl, "-$410.73");
  assert.equal(views[3].pnl, "—");
  assert.equal(views[3].dir, "Buy", "a trade the exchange gave no direction for is its side");
  // a liquidation says so in the room a row has; the whole words stay in the tooltip
  assert.equal(fillDir("Liquidated Cross Long", "sell"), "Liquidated");
  assert.equal(fillDir("Liquidated Isolated Short", "buy"), "Liquidated");
  assert.equal(fillDir("Close Long", "sell"), "Close Long");
  assert.equal(fillDir("", "sell"), "Sell");
  const liquidated = fillViews([fill({ dir: "Liquidated Cross Long", side: "sell" })])[0];
  assert.equal(liquidated.dir, "Liquidated");
  assert.match(liquidated.title, /Liquidated Cross Long 2.0000 ETH/);
  assert.equal(views[1].usd, "$6.1K");
  assert.equal(views[1].px, "3,050.00");
  assert.match(views[0].title, /Open Long 2\.0000 ETH at 3,000\.00 as taker, fee 1\.2000/);
  assert.equal(new Set(views.map((v) => v.key)).size, 4, "each row has a key of its own");
});

test("what X-Ray itself saw, the cost of the read and the errors of single dexs", () => {
  const seen = seenViews([
    { t_ms: 1_795_800_000_000, coin: "ETH", name: "ETH", side: "buy", as: "taker", px: 3000, usd: 250_000, intent_label: "OPEN LONG", confirmed: true },
    { t_ms: 1_795_800_001_000, coin: "BTC", name: "BTC", side: "sell", as: "maker", px: 60_000, usd: 90_000, intent_label: null, confirmed: false },
    { t_ms: 1_795_800_002_000, coin: "SOL", name: "SOL", side: "sell", as: "taker", px: 150, usd: 40_000, intent_label: "CLOSE LONG", confirmed: false },
  ]);
  assert.equal(seen[0].intent, "OPEN LONG");
  assert.equal(seen[1].intent, "", "a maker side has no intent");
  assert.equal(seen[2].intent, "CLOSE LONG est.", "an estimate says so");
  assert.equal(seen[1].as, "maker");
  assert.equal(seen[0].usd, "$250.0K");
  assert.equal(costLine({ weight: 62 }, { per_min: 240, ttl_ms: 60_000 }), "cost 62 weight of the 240 a minute X-Ray may use");
  assert.deepEqual(dexErrors({ errors: ["xyz: Hyperliquid answered 429"] }, { errors: ["xyz: Hyperliquid answered 429", "abc: no answer within 10 s"] }), ["xyz: Hyperliquid answered 429", "abc: no answer within 10 s"]);
  assert.deepEqual(dexErrors({ errors: [] }, null), []);
});

test("what the watch and alert buttons send and say", () => {
  assert.deepEqual(watchBody(ADDRESS, "  Desk whale ", false), { address: ADDRESS, label: "Desk whale", kind: "whale" });
  assert.deepEqual(watchBody(ADDRESS, "Desk whale", true), { address: ADDRESS, label: "Desk whale", kind: "whale", remove: true });
  assert.equal(cleanLabel("x".repeat(80)).length, LABEL_MAX);
  assert.deepEqual(alertBody(ADDRESS, true, "w"), { address: ADDRESS, on: true, label: "w" });
  assert.deepEqual(alertBody(ADDRESS, false, ""), { address: ADDRESS, on: false, label: "" });
  assert.deepEqual(buttonTexts({ watched: false, alert_next: false }), { watch: "+ Watchlist", alert: "Alert next trade" });
  assert.deepEqual(buttonTexts({ watched: true, alert_next: true }), { watch: "Watching", alert: "Alert armed" });
  assert.match(ALERT_TITLE, /on the markets X-Ray follows/);
  assert.match(WATCH_TITLE, /watch list/);
  assert.equal(watchToast("0xab..cd", true), "Watching 0xab..cd");
  assert.equal(watchToast("0xab..cd", false), "Stopped watching 0xab..cd");
  assert.match(alertArmedToast("0xab..cd", true, true), /Alert armed: 0xab\.\.cd is announced once.*added to the watch list/);
  assert.doesNotMatch(alertArmedToast("0xab..cd", true, false), /added to the watch list/);
  assert.equal(alertArmedToast("0xab..cd", false, false), "Alert cleared for 0xab..cd");
});
