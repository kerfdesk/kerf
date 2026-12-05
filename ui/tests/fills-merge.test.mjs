// My Fills from the exchange's history without a browser (src/fillsHistory.ts): the answer read leniently, a history row as the
// overlay draws it, the merge with the session's fills without duplicates, the notes, the keeper that asks once and again after
// a minute, and the arrows of a fill that has no markout. Run: node --test tests/fills-merge.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { fillLines, markoutLabel, markoutTone, parseFillRow } from "../src/chartMarkers.ts";
import { FillsHistoryKeeper, HISTORY_TTL_MS, mergeFills, noFillsNote, ownFillOf, parseHistory } from "../src/fillsHistory.ts";

const row = (extra = {}) => ({ id: "9001", t_ms: 1_700_000_000_000, px: 60000, sz: 0.5, side: "buy", dir: "Open Long", fee_usd: 0.75, closed_pnl: 0, oid: 77, maker: true, session: false, ...extra });

test("the answer is read leniently: rows that do not read are left out, the rest are sorted by time", () => {
  const answer = parseHistory({
    coin: "BTC",
    source: "exchange",
    account: "0xabc",
    from_ms: 1,
    truncated: true,
    note: null,
    fills: [row({ id: "2", t_ms: 20 }), row({ id: "1", t_ms: 10 }), { id: "bad" }, null, row({ id: "3", px: 0 }), row({ id: "4", side: "flat" }), row({ id: 5, t_ms: 30 })],
  });
  assert.deepEqual(answer.fills.map((fill) => [fill.id, fill.t_ms]), [["1", 10], ["2", 20], ["5", 30]]);
  assert.deepEqual([answer.source, answer.account, answer.truncated, answer.note], ["exchange", "0xabc", true, null]);
  for (const bad of [null, undefined, "x", 3, {}, { fills: "no" }]) assert.equal(parseHistory(bad), null, JSON.stringify(bad));
  // a source it does not know is the session's
  assert.equal(parseHistory({ fills: [], source: "?", note: "PAPER: no exchange history" }).source, "session");
  assert.equal(parseHistory({ fills: [], source: "session", note: "PAPER: no exchange history" }).note, "PAPER: no exchange history");
});

test("a fill of the history is an arrow with no markout, carrying what the exchange booked for it", () => {
  const fill = ownFillOf(row({ side: "sell", dir: "Close Long", closed_pnl: 12.3, fee_usd: 0.3, maker: false }));
  assert.deepEqual([fill.id, fill.t, fill.px, fill.sz, fill.usd, fill.buy, fill.m5, fill.m30, fill.liquidity], ["f9001", 1_700_000_000_000, 60000, 0.5, 30000, false, null, null, "taker"]);
  assert.deepEqual(fill.past, { dir: "Close Long", pnl: 12.3, fee: 0.3 });
  // its label is the P&L it closed, not a markout that was never measured; the tone follows it
  assert.equal(markoutLabel(fill), "+$12");
  assert.equal(markoutTone(fill), "gain");
  assert.equal(markoutLabel(ownFillOf(row({ closed_pnl: -2.5 }))), "-$2.50");
  assert.equal(markoutTone(ownFillOf(row({ closed_pnl: -2.5 }))), "loss");
  // an opening fill closed nothing: no label, no tone
  assert.equal(markoutLabel(ownFillOf(row())), "");
  assert.equal(markoutTone(ownFillOf(row())), "none");
  // the tooltip says where it comes from instead of a markout
  const lines = fillLines(fill, (px) => String(px), (usd) => `$${usd}`, () => "12:00:00");
  assert.equal(lines[0], "Sold $30000 @ 60000 · taker");
  assert.equal(lines[2], "Close Long · closed +$12 · fee $0.30 · from the exchange's history");
  // a session fill keeps its markout words
  const session = parseFillRow({ fill: true, t_ms: 5, detail: "BUY 1 BTC @ 100 ($100.00)", result: "maker", m5_bps: 1.5, m30_bps: -2 });
  assert.equal(markoutLabel(session), "+5s +1.5 / +30s -2.0");
  assert.equal(fillLines(session, String, String, () => "t")[2], "markout +5s +1.5 / +30s -2.0 bps");
});

const session = (extra = {}) => ({ id: "f9001", t: 1_700_000_000_000, px: 60000, sz: 0.5, usd: 30000, buy: true, m5: 1, m30: 2, liquidity: "maker", ...extra });

test("the merge has every fill once: the same id is the same fill, and so is the same side, price and size within two seconds", () => {
  const hist = [ownFillOf(row({ id: "9001" })), ownFillOf(row({ id: "9002", t_ms: 1_700_000_100_000, px: 60100 })), ownFillOf(row({ id: "9003", t_ms: 1_700_000_200_000, px: 60200 }))];
  // the session has the first one by its id, with the markouts the history does not have
  const merged = mergeFills([session()], hist);
  assert.deepEqual(merged.map((fill) => fill.id), ["f9001", "f9002", "f9003"]);
  assert.equal(merged[0].m30, 2, "the session's fill stays: it has the markouts");
  assert.equal(merged[0].past, undefined);
  assert.ok(merged[1].past, "a fill only the history has says what the exchange booked");
  // the session row has no exchange id: it is told apart by its shape and time (the log stamps the fill a moment after the exchange)
  const bare = mergeFills([session({ id: "f1700000000500.0", t: 1_700_000_000_900 })], hist);
  assert.deepEqual(bare.map((fill) => fill.id), ["f1700000000500.0", "f9002", "f9003"]);
  // the same price and size a minute later is another fill; so is the other side
  assert.equal(mergeFills([session({ id: "x", t: 1_700_000_060_000 })], hist).length, 4);
  assert.equal(mergeFills([session({ id: "x", buy: false })], hist).length, 4);
  // a history row listed twice is one
  assert.equal(mergeFills([], [hist[0], hist[0], hist[1]]).length, 2);
  // oldest first, whichever list a fill came from
  const mixed = mergeFills([session({ id: "late", t: 1_700_000_999_000, px: 1 })], hist);
  assert.deepEqual(mixed.map((fill) => fill.t), [...mixed.map((fill) => fill.t)].sort((a, b) => a - b));
  // no history: the session's fills as they are
  assert.deepEqual(mergeFills([session()], []), [session()]);
  assert.deepEqual(mergeFills([], []), []);
});

test("with no fill to draw the note says what was searched: this session, or the exchange's last 30 days", () => {
  assert.equal(noFillsNote(null), "fills: none of yours on this market in this session yet");
  assert.equal(noFillsNote({ source: "exchange", note: null }), "fills: none of yours on this market in the exchange's last 30 days");
  assert.equal(noFillsNote({ source: "session", note: "PAPER has no exchange history" }), "fills: none of yours on this market in this session yet (PAPER has no exchange history)");
});

function keeper(answers = []) {
  const asked = [];
  let now = 1_000_000;
  const pending = [];
  const read = (path) => {
    asked.push(path);
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  };
  let heard = 0;
  const k = new FillsHistoryKeeper(read, () => now, () => (heard += 1));
  return { k, asked, pending, tick: (ms) => (now += ms), heard: () => heard };
}

const answerOf = (coin, fills = [row()], extra = {}) => ({ coin, source: "exchange", account: "0xabc", from_ms: 0, fills, truncated: false, note: null, ...extra });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the history is asked once when a market opens, and again only after a minute while it stays open, never in a tight loop", async () => {
  const { k, asked, pending, tick, heard } = keeper();
  k.want("BTC");
  k.want("BTC");
  k.want("BTC");
  assert.deepEqual(asked, ["/api/fills/history?coin=BTC"], "asked once, though the chart looked three times");
  pending[0].resolve(answerOf("BTC"));
  await settle();
  assert.equal(heard(), 1, "the chart is told when the answer comes");
  assert.equal(k.fills.length, 1);
  assert.deepEqual(k.info, { source: "exchange", note: null, truncated: false });
  tick(HISTORY_TTL_MS - 1);
  k.want("BTC");
  assert.equal(asked.length, 1, "not before the minute is up");
  tick(1);
  k.want("BTC");
  assert.equal(asked.length, 2, "after the minute: again");
  // a second ask is not made while one is on its way
  tick(HISTORY_TTL_MS * 5);
  k.want("BTC");
  assert.equal(asked.length, 2);
  pending[1].resolve(answerOf("BTC", [row(), row({ id: "9002", t_ms: 1_700_000_001_000 })]));
  await settle();
  assert.equal(k.fills.length, 2);
});

test("a refusal is no failure: the fills stay as they were and the next ask is a minute later, not at once", async () => {
  const { k, asked, pending, tick } = keeper();
  k.want("BTC");
  pending[0].reject(new Error("no such route"));
  await settle();
  assert.deepEqual(k.fills, []);
  assert.equal(k.info, null);
  k.want("BTC");
  assert.equal(asked.length, 1, "a core that says no is not asked in a loop");
  tick(HISTORY_TTL_MS);
  k.want("BTC");
  assert.equal(asked.length, 2);
  // an answer that is not one changes nothing either
  pending[1].resolve("what");
  await settle();
  assert.deepEqual(k.fills, []);
  // and a refusal after a good answer keeps the good one
  tick(HISTORY_TTL_MS);
  k.want("BTC");
  pending[2].resolve(answerOf("BTC"));
  await settle();
  tick(HISTORY_TTL_MS);
  k.want("BTC");
  pending[3].reject(new Error("exchange unreachable"));
  await settle();
  assert.equal(k.fills.length, 1);
});

test("another market starts over, and the answer of the one left is let go", async () => {
  const { k, asked, pending } = keeper();
  k.want("BTC");
  k.want("ETH");
  assert.deepEqual(asked, ["/api/fills/history?coin=BTC", "/api/fills/history?coin=ETH"], "the new market is asked at once, not after a minute");
  pending[0].resolve(answerOf("BTC"));
  await settle();
  assert.deepEqual(k.fills, [], "BTC's late answer is for nobody now");
  assert.equal(k.coin, "ETH");
  pending[1].resolve(answerOf("ETH", [row({ id: "5" })]));
  await settle();
  assert.deepEqual(k.fills.map((fill) => fill.id), ["f5"]);
  // reset forgets it all
  k.reset();
  assert.deepEqual([k.coin, k.fills, k.info], ["", [], null]);
  // a coin with characters of a URL is asked safely (spot coins are "@123", HIP-3 names have colons)
  k.want("xyz:AAPL");
  assert.equal(asked.at(-1), "/api/fills/history?coin=xyz%3AAAPL");
  k.want("@107");
  assert.equal(asked.at(-1), "/api/fills/history?coin=%40107");
});
