// The iceberg: what the form's fields may hold and the request it sends (src/iceberg.ts), and the
// iceberg on the sandbox's simulated core (src/demo/iceberg.ts): one visible slice rests at a time,
// the next goes out once the last one is done, what filled never exceeds the total, and CANCEL ALL
// and FLATTEN ALL stop it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";
import { DEFAULT_ICEBERG_FORM, MAX_VARIANCE_PCT, crossNote, displayShare, icebergBlocked, icebergChip, icebergProblems, icebergRequest, icebergStartedText, icebergSummary, isOpenIceberg, pxOf, sliceCount, varianceOf } from "../src/iceberg.ts";

const form = (extra = {}) => ({ ...DEFAULT_ICEBERG_FORM, px: "100", pxFor: "T", total: "10", display: "2", ...extra });
const ctx = (extra = {}) => ({ coin: "T", spot: false, price: 100.5, szDecimals: 2, ...extra });

test("the form names what is missing before anything is sent", () => {
  assert.deepEqual(icebergProblems(form(), ctx()), { px: null, total: null, display: null, variance: null });
  assert.equal(icebergProblems(form({ px: "" }), ctx()).px, "enter the price the slices rest at");
  assert.equal(icebergProblems(form({ px: "0" }), ctx()).px, "a price above zero");
  assert.equal(icebergProblems(form({ total: "" }), ctx()).total, "enter the total size");
  assert.equal(icebergProblems(form({ total: "0.05" }), ctx()).total, "min $10 (Hyperliquid)");
  assert.equal(icebergProblems(form({ display: "" }), ctx()).display, "enter the visible size");
  assert.equal(icebergProblems(form({ display: "11" }), ctx()).display, "not larger than the total");
  assert.match(icebergProblems(form({ display: "0.05" }), ctx()).display, /^a slice could be worth \$5\.00: every order needs \$10$/);
  // the variation lowers the smallest slice
  assert.equal(icebergProblems(form({ display: "0.11" }), ctx()).display, null);
  assert.match(icebergProblems(form({ display: "0.11", variance: "20" }), ctx()).display, /^a slice could be worth \$8\.80/);
  assert.equal(icebergProblems(form({ variance: "51" }), ctx()).variance, `0 to ${MAX_VARIANCE_PCT}%`);
  assert.equal(icebergProblems(form({ variance: "-1" }), ctx()).variance, `0 to ${MAX_VARIANCE_PCT}%`);
  for (const variance of ["", "0", "15", "50"]) assert.equal(icebergProblems(form({ variance }), ctx()).variance, null, `variation "${variance}"`);
  // a price typed for another market is not this one's
  assert.equal(pxOf(form(), "ETH"), "");
  assert.equal(icebergProblems(form(), ctx({ coin: "ETH" })).px, "enter the price the slices rest at");
});

test("the start button says why it cannot be pressed, in the order of the fields", () => {
  assert.equal(icebergBlocked(form(), ctx({ coin: "" })), "Pick a market on the left first.");
  assert.equal(icebergBlocked(form({ px: "" }), ctx()), "Price: enter the price the slices rest at.");
  assert.equal(icebergBlocked(form({ total: "" }), ctx()), "Total: enter the total size.");
  assert.equal(icebergBlocked(form({ display: "11" }), ctx()), "Visible: not larger than the total.");
  assert.equal(icebergBlocked(form({ variance: "60" }), ctx()), "Variation: 0 to 50%.");
  assert.equal(icebergBlocked(form({ reduceOnly: true }), ctx({ spot: true })), "Reduce only: a spot pair has no reduce-only orders.");
  assert.equal(icebergBlocked(form(), ctx()), null);
});

test("the request is the core's: coins, a price, a variation, post-only or plain limit", () => {
  assert.deepEqual(icebergRequest(form(), ctx()), { coin: "T", is_buy: true, px: 100, total_sz: 10, display_sz: 2, variance_pct: 0, tif: "alo", reduce_only: false });
  assert.deepEqual(icebergRequest(form({ isBuy: false, variance: "15", tif: "gtc", reduceOnly: true }), ctx()), { coin: "T", is_buy: false, px: 100, total_sz: 10, display_sz: 2, variance_pct: 15, tif: "gtc", reduce_only: true });
  // a spot pair is never reduce-only
  assert.equal(icebergRequest(form({ reduceOnly: false }), ctx({ spot: true })).reduce_only, false);
  assert.equal(icebergRequest(form({ px: "" }), ctx()), null);
  assert.equal(varianceOf(""), null);
  assert.ok(Number.isNaN(varianceOf("x")));
});

test("quick shares of the total, the slice count and the crossing note", () => {
  assert.equal(displayShare(10, 20, 2), 2);
  assert.equal(displayShare(10, 5, 2), 0.5);
  assert.equal(displayShare(0.05, 5, 2), 0.01, "never below one lot");
  assert.equal(displayShare(0, 5, 2), 0);
  assert.equal(sliceCount(10, 2), 5);
  assert.equal(sliceCount(10, 3), 4);
  assert.equal(sliceCount(10, 0), 0);
  assert.match(crossNote(true, "alo", 101, 100.5), /^at or through the mid: a post-only slice is refused/);
  assert.match(crossNote(false, "gtc", 100, 100.5), /^at or through the mid: a plain limit slice fills as a taker/);
  assert.equal(crossNote(true, "alo", 100, 100.5), null);
  assert.equal(crossNote(false, "alo", 101, 100.5), null);
  assert.equal(crossNote(true, "alo", 100, undefined), null);
});

const snapshot = (extra = {}) => ({ id: 3, coin: "T", is_buy: true, px: "100", total_sz: "10", display_sz: "2", variance_pct: 10, tif: "post-only", reduce_only: false, filled_sz: "4", progress: 0.4, visible_sz: "2", slices_done: 2, state: "working", reason: "", started_ms: 0, finished_ms: null, events: [], ...extra });

test("the card: open states, the chip and the summary line", () => {
  for (const state of ["working", "crossed", "stopping"]) assert.equal(isOpenIceberg({ state }), true, state);
  for (const state of ["filled", "canceled", "failed"]) assert.equal(isOpenIceberg({ state }), false, state);
  assert.equal(icebergChip({ state: "working" }), "working");
  assert.equal(icebergChip({ state: "crossed" }), "crossed: retrying");
  assert.equal(icebergSummary(snapshot(), "ETH"), "BUY 4 of 10 ETH · 2 +-10% shown at 100 · post-only");
  assert.equal(icebergSummary(snapshot({ variance_pct: 0, tif: "limit", reduce_only: true, is_buy: false }), "ETH"), "SELL 4 of 10 ETH · 2 shown at 100 · limit · reduce-only");
  assert.equal(icebergStartedText({ id: 3, px: "100", total_sz: "10", display_sz: "2" }, "ETH", true, "alo"), "Iceberg #3 started: buy 10 ETH at 100 · 2 shown at a time · post-only");
  assert.match(icebergStartedText({ id: 3, px: "100", total_sz: "10", display_sz: "2" }, "ETH", false, "gtc"), /: sell 10 ETH at 100 .* plain limit$/);
});

// the iceberg on the simulated core

const NOW = 1_795_800_000_000;

function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const iceberg = (id) => sim.state().icebergs.find((i) => i.id === id);
  const book = (coin = "ETH") => {
    const m = sim.byCoin.get(coin);
    return { bid: m.bid, ask: m.ask, tick: m.tick };
  };
  const owned = (id) => sim.state().orders.filter((o) => o.owner === `iceberg#${id}`);
  return { sim, post, ok, run, iceberg, book, owned };
}

test("sandbox: one visible slice rests at a time, the next goes out when it is done, and the total is never exceeded", () => {
  const d = desk(21);
  d.ok("/api/select", { coin: "ETH" });
  const { bid, tick } = d.book();
  const price = Number((bid - 2 * tick).toFixed(2));
  const started = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.09, display_sz: 0.02, variance_pct: 20 });
  assert.equal(started.px, String(price));
  assert.equal(started.total_sz, "0.09");
  assert.equal(started.display_sz, "0.02");
  assert.equal(d.iceberg(started.id).state, "working");
  assert.equal(d.iceberg(started.id).tif, "post-only");
  assert.equal(d.owned(started.id).length, 1, "the first slice rests");
  const market = d.sim.byCoin.get("ETH");
  const jump = (factor) => {
    d.sim.groups.get(market.group).u *= factor;
  };
  const sizes = [];
  let seen = d.iceberg(started.id);
  for (let round = 0; round < 40 && seen.state !== "filled"; round += 1) {
    // the slice on the book is the only one, and within the visible size and its variation
    const resting = d.owned(started.id);
    assert.ok(resting.length <= 1, `${resting.length} slices on the book at once`);
    if (resting.length === 1) {
      const sz = Number(resting[0].orig_sz);
      sizes.push(sz);
      assert.equal(seen.visible_sz, resting[0].orig_sz);
      const left = Number((0.09 - Number(seen.filled_sz)).toFixed(4));
      assert.ok((sz >= 0.016 - 1e-9 && sz <= 0.024 + 1e-9) || sz === left, `slice ${sz} with ${left} left`);
      // the market falls through the price: the slice fills in full, and the next one waits for it
      jump(0.994);
      d.run(1);
      seen = d.iceberg(started.id);
      assert.ok(Number(seen.filled_sz) <= 0.09 + 1e-12, `filled ${seen.filled_sz} of 0.09`);
      assert.ok(seen.progress >= 0 && seen.progress <= 1);
      jump(1 / 0.994);
    }
    // back above the price: the next slice goes out within a second or two
    d.run(14);
    seen = d.iceberg(started.id);
  }
  assert.equal(seen.state, "filled", `${seen.state}: ${seen.reason}`);
  assert.equal(seen.filled_sz, "0.09");
  assert.equal(seen.progress, 1);
  assert.ok(seen.slices_done >= 4 && seen.slices_done <= 6, `${seen.slices_done} slices for 0.09 shown 0.02 at a time`);
  assert.equal(sizes.length, seen.slices_done, "every slice rested before it filled");
  assert.equal(Number(sizes.reduce((sum, sz) => sum + sz, 0).toFixed(2)), 0.09, "the slices add up to the total");
  assert.equal(seen.visible_sz, null);
  assert.ok(seen.reason.startsWith("filled 0.09 in "), seen.reason);
  assert.equal(d.owned(started.id).length, 0);
  assert.equal(d.sim.state().positions.find((p) => p.coin === "ETH").szi, "0.09");
  assert.ok(d.sim.state().alerts.some((a) => a.message.startsWith(`iceberg#${started.id}: filled`)));
});

test("sandbox: a post-only slice the market is through is refused and tried again, a plain limit takes", () => {
  const d = desk(22);
  // a buy 2 % above the ask would cross the book: post-only waits (crossed), it does not rest and does not fill
  const through = Number((d.book().ask * 1.02).toFixed(2));
  const waiting = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: through, total_sz: 0.04, display_sz: 0.02, tif: "alo" });
  assert.equal(d.iceberg(waiting.id).state, "crossed");
  assert.equal(d.owned(waiting.id).length, 0);
  assert.equal(d.iceberg(waiting.id).filled_sz, "0");
  d.run(20);
  assert.equal(d.iceberg(waiting.id).state, "crossed", "tried again, still through");
  assert.ok(d.iceberg(waiting.id).events.some((e) => e.kind === "crossed"));
  assert.ok(d.sim.state().exec_log.filter((row) => row.owner === `iceberg#${waiting.id}` && row.kind === "place").length >= 2, "tried more than once");
  // a plain limit through the market takes at the touch, slice after slice, and is done in a few steps
  const taking = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: through, total_sz: 0.06, display_sz: 0.02, tif: "gtc" });
  d.run(12);
  const done = d.iceberg(taking.id);
  assert.equal(done.state, "filled", done.reason);
  assert.equal(done.filled_sz, "0.06");
  assert.equal(done.slices_done, 3);
  assert.equal(done.tif, "limit");
  assert.ok(d.sim.state().exec_log.some((row) => row.owner === `engine#${taking.id}` && row.kind === "fill"), "booked as fills");
  d.ok("/api/iceberg/cancel", { id: waiting.id });
  assert.equal(d.iceberg(waiting.id).state, "canceled");
});

test("sandbox: cancel, CANCEL ALL and FLATTEN ALL stop it and take the slice off the book", () => {
  const d = desk(23);
  const { bid, tick } = d.book();
  const price = Number((bid - 5 * tick).toFixed(2));
  const a = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.1, display_sz: 0.02 });
  const b = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.1, display_sz: 0.02 });
  const c = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.1, display_sz: 0.02 });
  d.run(4);
  assert.equal(d.sim.state().orders.filter((o) => o.owner.startsWith("iceberg#")).length, 3);
  d.ok("/api/iceberg/cancel", { id: a.id });
  assert.equal(d.iceberg(a.id).state, "canceled");
  assert.equal(d.iceberg(a.id).reason, "canceled by the user");
  assert.equal(d.owned(a.id).length, 0);
  assert.equal(d.post("/api/iceberg/cancel", { id: a.id }).body.ok, false, "a finished iceberg cannot be canceled again");
  const all = d.ok("/api/cancel-all");
  assert.ok(all.engines >= 2);
  for (const id of [b.id, c.id]) {
    assert.equal(d.iceberg(id).state, "canceled");
    assert.match(d.iceberg(id).reason, /^stopped by CANCEL ALL \/ FLATTEN ALL/);
  }
  assert.equal(d.sim.state().orders.filter((o) => o.owner.startsWith("iceberg#")).length, 0);
  // FLATTEN ALL stops a new one the same way
  const e = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.1, display_sz: 0.02 });
  d.ok("/api/flatten-all", {});
  assert.equal(d.iceberg(e.id).state, "canceled");
  assert.equal(d.owned(e.id).length, 0);
  // what was filled before the stop stays filled
  assert.ok(Number(d.iceberg(e.id).filled_sz) <= 0.1);
});

test("sandbox: the core's refusals", () => {
  const d = desk(24);
  const { bid } = d.book();
  const base = { coin: "ETH", is_buy: true, px: bid, total_sz: 0.1, display_sz: 0.02 };
  const refused = (extra) => {
    const answer = d.post("/api/iceberg/start", { ...base, ...extra });
    assert.equal(answer.body.ok, false, JSON.stringify(extra));
    return answer.body.error;
  };
  assert.match(refused({ display_sz: 0.2 }), /^the visible size cannot be larger than the total$/);
  assert.match(refused({ display_sz: 0.001 }), /^a slice could be worth \$[\d.]+: every order needs at least \$10, so raise the visible size or lower the variation$/);
  assert.match(refused({ variance_pct: 51 }), /^the size variation must be between 0 and 50%$/);
  assert.match(refused({ tif: "ioc" }), /^unknown time in force 'ioc' \(alo or gtc\)$/);
  assert.match(refused({ px: 0 }), /^enter the price the iceberg rests at$/);
  assert.match(refused({ total_sz: 0 }), /^enter the total size$/);
  assert.match(refused({ coin: "@107", is_buy: false, reduce_only: true, px: 30, total_sz: 5, display_sz: 1 }), /^a spot pair has no reduce-only orders$/);
  assert.match(refused({ coin: "nowhere" }), /^unknown market nowhere$/);
  // reduce-only with nothing to reduce ends the iceberg, and says so
  const none = d.ok("/api/iceberg/start", { ...base, reduce_only: true });
  d.run(2);
  assert.equal(d.iceberg(none.id).state, "failed");
  assert.match(d.iceberg(none.id).reason, /^reduce-only: no short ETH position to reduce$/);
  // sixteen at once, never a seventeenth
  const many = desk(25);
  const price = many.book().bid - 20 * many.book().tick;
  for (let i = 0; i < 16; i += 1) many.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.1, display_sz: 0.02 });
  assert.match(many.post("/api/iceberg/start", { coin: "ETH", is_buy: true, px: price, total_sz: 0.1, display_sz: 0.02 }).body.error, /^16 icebergs are working already: stop one first$/);
});

test("sandbox: the price is put on the tick grid away from the market and every number of the state is finite", () => {
  const d = desk(26);
  const { bid, tick } = d.book();
  const odd = bid - 3.37 * tick;
  const buy = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: true, px: odd, total_sz: 0.1, display_sz: 0.02 });
  assert.ok(Number(buy.px) <= odd + 1e-9, "a buy never rounds up");
  const sell = d.ok("/api/iceberg/start", { coin: "ETH", is_buy: false, px: d.book().ask + 3.37 * tick, total_sz: 0.1, display_sz: 0.02 });
  assert.ok(Number(sell.px) >= d.book().ask + 3.37 * tick - 1e-9, "a sell never rounds down");
  d.run(8);
  const check = (value, path) => {
    if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is ${value}`);
    else if (Array.isArray(value)) value.forEach((item, i) => check(item, `${path}[${i}]`));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) check(item, `${path}.${key}`);
  };
  check(d.sim.state().icebergs, "icebergs");
  assert.ok(TICK_MS > 0);
});

// 10 HYPE typed into the form were 10 BTC after the market had changed
test("the sizes in coins are of the market they were given for, on either desk; another market starts without them, and back on the first they are there", () => {
  for (const totalFor of ["T", "T|1000"]) {
    const typed = form({ totalFor, displayFor: "T" });
    assert.deepEqual([icebergRequest(typed, ctx()).total_sz, icebergRequest(typed, ctx()).display_sz], [10, 2]);
    const elsewhere = ctx({ coin: "BTC" });
    assert.equal(icebergProblems(typed, elsewhere).total, "enter the total size");
    assert.equal(icebergProblems(typed, elsewhere).display, "enter the visible size");
    // also with a price of its own there
    assert.equal(icebergRequest({ ...typed, px: "60000", pxFor: "BTC" }, elsewhere), null);
  }
});
