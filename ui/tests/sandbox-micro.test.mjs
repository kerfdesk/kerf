// The sandbox's order flow, on the simulated core and without a browser: the signals of the
// selected market (state.micro: weighted book imbalance, VPIN, absorption) made from the
// simulator's own book and prints with the core's formulas, the Toxicity Guard of a simulated
// Smart Maker, the Adaptive Slice of a simulated Passive TWAP, the open interest profile read from
// the simulated recording, and Hyperliquid's 30-minute candles. The port of the core's signals
// (src/demo/micro.ts) is checked against the cases of crates/hl-engines/src/microstructure_tests.rs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ABSORPTIONS_KEPT, ABSORPTION_TTL_MS, ADAPTIVE_DEFAULTS, Microstructure, VPIN_MIN_BUCKET_USD, Vpin, adaptiveProblem, planAdaptive, weightedObi } from "../src/demo/micro.ts";
import { SimRecording } from "../src/demo/recording.ts";
import { loadScriptEngineSync } from "../src/demo/scriptEngine.ts";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";

const NOW = 1_795_800_000_000;
const TICKS_PER_MINUTE = 60_000 / TICK_MS;

function desk(seed = 42, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  const ok = (path, body = {}) => {
    const answer = sim.request("POST", path, body);
    assert.equal(answer.body.ok, true, `${path} ${JSON.stringify(body)}: ${answer.body.error}`);
    return answer.body.data;
  };
  const refused = (path, body = {}) => {
    const answer = sim.request("POST", path, body);
    assert.equal(answer.body.ok, false, `${path} ${JSON.stringify(body)} should have been refused`);
    assert.equal(answer.status, 400);
    return answer.body.error;
  };
  const read = (path) => {
    const answer = sim.request("GET", path);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  return { sim, messages, run, ok, refused, read };
}

// ---------------------------------------------------------------------------------------------
// the port of the core's signals, on the cases of its own tests

const level = (px, sz) => [px, sz];

test("imbalance weighs the touch most, only the asked levels count, and it has no value without both sides", () => {
  const even = { bids: [level(99, 10), level(98, 10)], asks: [level(101, 10), level(102, 10)] };
  assert.ok(Math.abs(weightedObi(even.bids, even.asks, 10, 5)) < 0.02);
  assert.ok(weightedObi([level(99, 20), level(98, 10)], even.asks, 10, 5) > 0.25, "twice the size at the best bid");
  const far = { bids: [level(99, 10), level(90, 1000)], asks: even.asks };
  assert.ok(Math.abs(weightedObi(far.bids, far.asks, 10, 5)) < 0.05, "a level 1,000 bps away weighs 2^-200");
  assert.ok(weightedObi(far.bids, far.asks, 10, 5000) > 0.5, "a long half life counts it again");
  assert.ok(Math.abs(weightedObi([level(99, 10), level(98.9, 500)], [level(101, 10)], 1, 5)) < 0.02, "only the asked levels count");
  assert.equal(weightedObi([], even.asks, 10, 5), null);
  assert.equal(weightedObi([level(99, 10)], [level(101, 0)], 10, 5), 1);
  assert.equal(weightedObi(even.bids, even.asks, 10, 0), null);
});

test("VPIN is the mean imbalance of the full buckets of its window; a print larger than a bucket spills over", () => {
  let vpin = new Vpin(10_000, 10);
  assert.equal(vpin.value(), null);
  for (let i = 0; i < 5; i += 1) {
    vpin.onPrint(5_000, true);
    vpin.onPrint(5_000, false);
  }
  assert.equal(vpin.buckets(), 5);
  assert.ok(vpin.value() < 1e-9, "balanced buckets");
  for (let i = 0; i < 5; i += 1) vpin.onPrint(10_000, true);
  assert.ok(Math.abs(vpin.value() - 0.5) < 1e-9, "five one-sided buckets of ten");
  vpin.onPrint(100_000, false);
  assert.ok(Math.abs(vpin.value() - 1) < 1e-9, "the balanced ones have left the window");
  vpin = new Vpin(10_000, 10);
  vpin.onPrint(25_000, true);
  assert.equal(vpin.buckets(), 2);
  assert.ok(Math.abs(vpin.filling() - 0.5) < 1e-9, "two full buckets and half of the third");
  assert.equal(new Vpin(10, 10).bucketUsd(), VPIN_MIN_BUCKET_USD);
  vpin = new Vpin(10_000, 10);
  vpin.onPrint(Number.NaN, true);
  vpin.onPrint(-5, true);
  assert.equal(vpin.filling(), 0);
  assert.equal(Vpin.bucketFor(43_200_000_000), 1_000_000);
  assert.equal(Vpin.bucketFor(0), VPIN_MIN_BUCKET_USD);
});

test("the VPIN ring matches a plain count over random prints, for windows of 1, 5, 30 and 64", () => {
  let seed = 0x12345678;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  for (const window of [1, 5, 30, 64]) {
    const bucket = 7_500;
    const vpin = new Vpin(bucket, window);
    let buy = 0;
    let sell = 0;
    const closed = [];
    for (let n = 0; n < 20_000; n += 1) {
      const usd = (rand() % 9_000) + 1;
      const isBuy = rand() % 3 !== 0;
      vpin.onPrint(usd, isBuy);
      let left = usd;
      while (left > 0) {
        const part = Math.min(left, bucket - buy - sell);
        if (isBuy) buy += part;
        else sell += part;
        left -= part;
        if (buy + sell >= bucket * (1 - 1e-12)) {
          closed.push(Math.min(Math.abs(buy - sell) / bucket, 1));
          buy = 0;
          sell = 0;
        }
      }
      const tail = closed.slice(Math.max(0, closed.length - window));
      if (tail.length >= Math.min(5, window)) assert.ok(Math.abs(vpin.value() - tail.reduce((a, b) => a + b, 0) / tail.length) < 1e-9, `window ${window}`);
      else assert.equal(vpin.value(), null);
    }
  }
});

test("a level that takes twice what it shows and holds absorbed; one that gives way, or sees too little flow, did not", () => {
  const book = (bids, asks) => [bids, asks];
  const quote = (bidSz) => book([level(100, bidSz), level(99.9, 50)], [level(100.1, 50)]);
  let micro = new Microstructure(14_400_000);
  micro.onBook(...quote(100), 0.1, 0);
  for (let i = 0; i < 5; i += 1) {
    micro.onTrade(100, 50, false, 100 + i * 100);
    micro.onBook(...quote(90), 0.1, 150 + i * 100);
  }
  const events = micro.absorptions();
  assert.equal(events.length, 1, JSON.stringify(events));
  assert.deepEqual([events[0].side, events[0].px], ["bid", 100]);
  assert.ok(events[0].hit_usd >= 20_000 && Math.abs(events[0].shown_usd - 10_000) < 1e-6);
  assert.equal(micro.absorbing(events[0].at_ms + 1_000), "bid");
  assert.equal(micro.absorbing(events[0].at_ms + ABSORPTION_TTL_MS + 1), null);
  micro.onTrade(100, 100, false, 700);
  assert.equal(micro.absorptions().length, 1, "more sells into the same level in the same window: no second event");
  // the bid is eaten and not refilled: a sweep
  micro = new Microstructure(14_400_000);
  micro.onBook(...book([level(100, 100)], [level(100.1, 50)]), 0.1, 0);
  micro.onTrade(100, 100, false, 100);
  micro.onBook(...book([level(100, 10)], [level(100.1, 50)]), 0.1, 150);
  micro.onTrade(100, 120, false, 200);
  micro.onBook(...book([level(100, 5)], [level(100.1, 50)]), 0.1, 250);
  assert.equal(micro.absorptions().length, 0, "the shown size fell under half its high");
  // buys into the ask are resistance
  micro = new Microstructure(14_400_000);
  micro.onBook(...book([level(99.9, 50)], [level(100, 100)]), 0.1, 0);
  micro.onTrade(100, 250, true, 100);
  micro.onBook(...book([level(99.9, 50)], [level(100, 95)]), 0.1, 150);
  assert.equal(micro.absorptions()[0].side, "ask");
  // flow under the floor never counts
  micro = new Microstructure(14_400_000);
  micro.onBook(...book([level(100, 1)], [level(100.1, 50)]), 0.1, 0);
  micro.onTrade(100, 40, false, 100);
  micro.onBook(...book([level(100, 1)], [level(100.1, 50)]), 0.1, 150);
  assert.equal(micro.absorptions().length, 0, "$4,000 of sells is under the $5,000 floor");
});

test("the three signals stay bounded over fifty thousand books and prints, and the ring keeps sixteen absorptions, newest first", () => {
  const micro = new Microstructure(1_440_000);
  let seed = 7;
  let now = 0;
  for (let i = 0; i < 50_000; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    now += 20;
    const mid = 100 + ((seed >>> 8) % 50) / 10;
    micro.onBook([level(mid - 0.05, 1 + ((seed >>> 4) % 100))], [level(mid + 0.05, 50)], 0.1, now);
    micro.onTrade(mid - 0.05, ((seed >>> 3) % 30) + 1, seed % 2 === 0, now);
    const signals = micro.signals(now);
    assert.ok(signals.obi === null || (signals.obi >= -1 && signals.obi <= 1));
    assert.ok(signals.vpin === null || (signals.vpin >= 0 && signals.vpin <= 1));
  }
  assert.notEqual(micro.signals(now).vpin, null);
  const kept = micro.absorptions();
  assert.ok(kept.length <= ABSORPTIONS_KEPT);
  assert.ok(kept.every((event, i) => i === 0 || event.at_ms <= kept[i - 1].at_ms), "newest first");
});

// ---------------------------------------------------------------------------------------------
// the signals of the sandbox's own market

test("state.micro is null before the first book, then follows the selected market; the same seed gives the same signals", () => {
  const cold = new DemoDesk({ seed: 3, now: NOW, warmupTicks: 0 });
  assert.equal(cold.state().micro, null, "no book yet");
  cold.tick();
  const first = cold.state().micro;
  assert.equal(first.coin, "HYPE");
  assert.equal(first.vpin, null, "no full bucket yet");
  const a = desk(5);
  const b = desk(5);
  a.run(300);
  b.run(300);
  assert.deepEqual(a.sim.state().micro, b.sim.state().micro);
  const other = desk(6);
  other.run(300);
  assert.notDeepEqual(other.sim.state().micro, a.sim.state().micro);
  a.ok("/api/select", { coin: "ETH" });
  assert.equal(a.sim.state().micro.coin, "ETH");
  assert.deepEqual(a.sim.microOf("ETH"), a.sim.state().micro);
  assert.equal(a.sim.microOf("NOPE"), null);
});

test("the imbalance is the core's formula on the book the sandbox streams", () => {
  const d = desk(11);
  d.ok("/api/select", { coin: "HYPE" });
  let checked = 0;
  for (let i = 0; i < 400; i += 1) {
    d.sim.tick();
    const book = d.messages.findLast((message) => message.t === "book" && message.coin === "HYPE");
    const state = d.messages.findLast((message) => message.t === "state");
    if (!book || !state || state.now !== book.time) continue;
    // written plainly: (B - A) / (B + A) over the top ten levels, each weighted by 2^(-distance in bps / 5)
    const bestBid = Number(book.bids[0][0]);
    const bestAsk = Number(book.asks[0][0]);
    const mid = (bestBid + bestAsk) / 2;
    const side = (levels) => levels.slice(0, 10).reduce((sum, [px, sz]) => sum + Number(sz) * Number(px) * 2 ** (-((Math.abs(Number(px) - mid) / mid) * 10_000) / 5), 0);
    const b = side(book.bids);
    const a = side(book.asks);
    const want = (b - a) / (b + a);
    assert.ok(Math.abs(state.micro.obi - want) < 1e-12, `tick ${i}: ${state.micro.obi} against ${want}`);
    assert.ok(state.micro.obi >= -1 && state.micro.obi <= 1);
    checked += 1;
  }
  assert.ok(checked >= 150, `${checked} frames compared`);
});

test("VPIN has no value until five buckets are full, then lives in 0..1 over at most ten, with the bucket of two seconds of the day's volume", () => {
  const sim = new DemoDesk({ seed: 8, now: NOW, warmupTicks: 0 });
  sim.attach(() => {});
  let sawNull = false;
  let sawValue = false;
  for (let i = 0; i < 600; i += 1) {
    sim.tick();
    const micro = sim.state().micro;
    assert.ok(micro.vpin_buckets <= 10 && micro.vpin_window === 10);
    assert.ok(micro.vpin_filling >= 0 && micro.vpin_filling <= 1);
    if (micro.vpin_buckets < 5) {
      assert.equal(micro.vpin, null, `${micro.vpin_buckets} buckets`);
      sawNull = true;
    } else {
      assert.ok(micro.vpin >= 0 && micro.vpin <= 1);
      sawValue = true;
    }
  }
  assert.ok(sawNull && sawValue, "it warmed up in the run");
  const volume = sim.byCoin.get("HYPE").volume;
  assert.equal(sim.state().micro.bucket_usd, Math.max(1_000, (volume / 86_400) * 2));
});

test("absorptions: in the core's shape, newest first, at most sixteen, on the touch they happened at, and the sandbox has them", () => {
  let total = 0;
  for (const seed of [42, 7, 1]) {
    const d = desk(seed);
    d.ok("/api/select", { coin: "HYPE" });
    const m = d.sim.byCoin.get("HYPE");
    const seen = new Map();
    for (let i = 0; i < 4 * TICKS_PER_MINUTE; i += 1) {
      d.sim.tick();
      const micro = d.sim.microOf("HYPE");
      assert.ok(micro.absorptions.length <= 16);
      micro.absorptions.forEach((event, at, list) => {
        assert.deepEqual(Object.keys(event).sort(), ["at_ms", "hit_usd", "px", "shown_usd", "side"]);
        assert.ok(event.side === "bid" || event.side === "ask");
        assert.ok(event.hit_usd >= 2 * event.shown_usd && event.hit_usd >= 5_000, "twice what it showed, and not under the floor");
        if (at > 0) assert.ok(event.at_ms <= list[at - 1].at_ms, "newest first");
      });
      const fresh = micro.absorptions[0];
      if (fresh && fresh.at_ms === d.sim.now && !seen.has(`${fresh.side}|${fresh.at_ms}`)) {
        seen.set(`${fresh.side}|${fresh.at_ms}`, fresh);
        // the level that absorbed is the touch of its side now
        assert.equal(fresh.px, fresh.side === "bid" ? m.bid : m.ask, "the absorbing level is the best price of its side");
        if (micro.absorptions.filter((event) => event.at_ms === fresh.at_ms).length === 1) assert.equal(micro.absorbing, fresh.side, "a lone absorption is the one that is current");
      }
      if (micro.absorbing !== null) assert.ok(micro.absorptions.some((event) => event.side === micro.absorbing && d.sim.now - event.at_ms <= 5_000), "absorbing names a side that absorbed in the last 5 s");
    }
    total += seen.size;
  }
  assert.ok(total > 0, "the sandbox shows absorptions");
});

test("the signals stand still while the market data is down, and pick up again after it", () => {
  const d = desk(9);
  d.run(40);
  const before = d.sim.microOf("HYPE");
  d.ok("/api/drill/reconnect", {});
  d.run(10);
  assert.deepEqual(d.sim.microOf("HYPE").obi, before.obi, "no book arrived meanwhile");
  assert.deepEqual(d.sim.microOf("HYPE").vpin_buckets, before.vpin_buckets);
  d.run(80);
  assert.notEqual(d.sim.microOf("HYPE").obi, before.obi, "the book moves on after the outage");
});

// ---------------------------------------------------------------------------------------------
// the Toxicity Guard of a Smart Maker

const toxic = (d, body = {}) => d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, offset_ticks: 20, max_chase_bps: 500, ...body });
const chaseOf = (d, id) => d.sim.state().chases.find((chase) => chase.id === id);

test("the guard is off unless asked for: the task carries its fields, and nothing it does changes", () => {
  const plain = desk(21);
  const withField = desk(21);
  const a = toxic(plain);
  const b = toxic(withField, { toxicity: { enabled: false, vpin_high: 0.1, vpin_pause: 0.1, obi_against: 0.01 } });
  plain.run(1200);
  withField.run(1200);
  const left = chaseOf(plain, a.id);
  const right = chaseOf(withField, b.id);
  assert.deepEqual(left.toxicity, { enabled: false, state: "none", ticks: 0, until_ms: null, vpin: left.toxicity.vpin, obi: left.toxicity.obi, stats: { retreats: 0, pauses: 0, absorption_returns: 0 } });
  assert.notEqual(left.toxicity.vpin, null, "the signals are read even with the guard off");
  assert.deepEqual(right, left, "a guard that is switched off changes nothing, whatever its other settings say");
  // what a request may leave out, and what it may not get wrong
  assert.equal(chaseOf(plain, toxic(plain, { toxicity: null }).id).toxicity.enabled, false);
  assert.equal(chaseOf(plain, toxic(plain, { toxicity: { vpin_high: 0.9 } }).id).toxicity.enabled, false, "a settings object without `enabled` is off");
  assert.equal(chaseOf(plain, toxic(plain, { toxicity: { enabled: true } }).id).toxicity.enabled, true);
  assert.match(plain.refused("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, toxicity: { vpin_high: "high" } }), /^toxicity\.vpin_high: invalid type: string "high", expected f64$/);
  assert.match(plain.refused("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, toxicity: { enabled: 1 } }), /^toxicity\.enabled: invalid type: integer `1`, expected bool$/);
  assert.match(plain.refused("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, toxicity: { retreat_ticks: 1.5 } }), /^toxicity\.retreat_ticks: invalid type: floating point `1.5`, expected i32$/);
  assert.match(plain.refused("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, toxicity: { hold_ms: -1 } }), /^toxicity\.hold_ms: invalid type: integer `-1`, expected u64$/);
  assert.match(plain.refused("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, toxicity: [] }), /^toxicity: invalid type: sequence, expected a map$/);
});

test("the guard's rules, one reading at a time: a step back, off the book, held, released, and the absorption on the order's own side", () => {
  const d = desk(22);
  const buy = chaseOf(d, toxic(d, { toxicity: { enabled: true } }).id);
  const sim = d.sim;
  const chase = sim.chases.find((c) => c.id === buy.id);
  const flow = (obi, vpin, absorbing = null) => ({ obi, vpin, absorbing, at_ms: sim.now });
  // the task keeps its events newest first: read them in the order they happened
  const events = () => chase.events.filter((e) => e.kind === "toxicity").map((e) => e.text).reverse();
  sim.now = NOW;
  // one-sided flow with the asks heavier than the bids is against a buy: VPIN 0.65 over 0.6 steps it back
  sim.toxicityFlow(chase, flow(-0.4, 0.65));
  assert.equal(chase.toxState.level, 1);
  assert.equal(events()[0], "toxicity: VPIN 0.65, book +0.40 against the order - 1 tick(s) back");
  const json = sim.toxicityJson(chase);
  assert.deepEqual([json.state, json.ticks, json.until_ms, json.vpin, json.obi, json.stats.retreats], ["retreat", 1, NOW + 1_500, 0.65, -0.4, 1]);
  // a book that leans the order's way is not against it
  sim.toxicityFlow(chase, flow(0.4, 0.95));
  assert.equal(chase.toxState.level, 1, "nothing worse from a book that leans the other way");
  // VPIN 0.85 with the book against: off the book
  sim.toxicityFlow(chase, flow(-0.4, 0.85));
  assert.equal(chase.toxState.level, 2);
  assert.equal(events()[1], "toxicity: VPIN 0.85, book +0.40 against the order - off the book until the flow calms down");
  assert.equal(chase.toxState.stats.pauses, 1);
  // held for hold_ms from the last reading that called for it, and 250 ms past each one that keeps it
  sim.now = NOW + 1_000;
  sim.toxicityFlow(chase, flow(-0.4, 0.85));
  assert.equal(chase.toxState.until, NOW + 1_000 + 1_500);
  assert.equal(chase.toxState.stats.pauses, 1, "the same pause is not counted twice");
  sim.now = NOW + 2_400;
  assert.equal(sim.toxLevel(chase), 2, "still held");
  // the flow calms down: the book levels out and VPIN falls under vpin_high - vpin_release; after hold_ms it is over
  sim.toxicityFlow(chase, flow(-0.05, 0.3));
  sim.now = NOW + 2_501;
  assert.equal(sim.toxLevel(chase), 0, "the hold ran out");
  // while VPIN stays one-sided and the book leans against it at least half as far, the hold goes on 250 ms past each reading
  sim.now = NOW + 10_000;
  sim.toxicityFlow(chase, flow(-0.4, 0.7));
  assert.equal(chase.toxState.level, 1);
  sim.now = NOW + 11_400;
  sim.toxicityFlow(chase, flow(-0.2, 0.55));
  assert.equal(chase.toxState.until, Math.max(NOW + 10_000 + 1_500, NOW + 11_400 + 250));
  // an absorption of the order's own side (the bid of a buy) ends it at once
  sim.toxicityFlow(chase, flow(-0.4, 0.7, "bid"));
  assert.equal(chase.toxState.level, 0);
  assert.equal(chase.toxState.stats.absorption_returns, 1);
  assert.equal(events().at(-1), "absorption on the bid: back to the best bid");
  // an absorption of the other side is nothing to a buy, and with nothing held there is nothing to end
  sim.toxicityFlow(chase, flow(-0.4, 0.7, "ask"));
  assert.equal(chase.toxState.level, 1);
  sim.toxicityFlow(chase, flow(0, 0.1, "bid"));
  assert.equal(chase.toxState.stats.absorption_returns, 2);
  sim.toxicityFlow(chase, flow(0, 0.1, "bid"));
  assert.equal(chase.toxState.stats.absorption_returns, 2, "no second return when nothing is held");
});

test("a Smart Maker with the guard on steps back or leaves the book on one-sided flow, says so, and never rests while it is off the book", () => {
  let held = 0;
  let steps = 0;
  let pauses = 0;
  let returns = 0;
  const texts = new Set();
  // thresholds low enough for the simulated book to cross them within minutes
  for (const [seed, isBuy] of [[42, true], [42, false], [7, true], [1, false]]) {
    const d = desk(seed);
    const started = toxic(d, { is_buy: isBuy, toxicity: { enabled: true, obi_against: 0.1, vpin_high: 0.5, vpin_pause: 0.7 } });
    const sim = d.sim;
    const chase = sim.chases.find((c) => c.id === started.id);
    for (let i = 0; i < 3 * TICKS_PER_MINUTE; i += 1) {
      sim.tick();
      const json = chaseOf(d, started.id);
      if (json.toxicity.state !== "none") {
        held += 1;
        assert.equal(json.phase, "retreat", "a task the guard holds back reads as retreating");
        assert.equal(json.toxicity.ticks, 1);
        assert.ok(json.toxicity.until_ms >= sim.now);
      }
      if (json.toxicity.state === "pause") {
        assert.equal(json.resting_px, null, "off the book");
        assert.equal([...sim.rests.values()].filter((rest) => rest.owner === chase.owner).length, 0, "no order of the task rests on the simulated exchange");
      }
    }
    const stats = chaseOf(d, started.id).toxicity.stats;
    steps += stats.retreats;
    pauses += stats.pauses;
    returns += stats.absorption_returns;
    for (const event of chaseOf(d, started.id).events) if (event.kind === "toxicity") texts.add(event.text);
  }
  assert.ok(steps + pauses > 0, "the guard acted");
  assert.ok(held > 0 && pauses > 0 && returns > 0, `held ${held} ticks, ${steps} steps back, ${pauses} off the book, ${returns} returns`);
  for (const text of texts) {
    assert.match(text, /^(toxicity: VPIN \d\.\d\d, book [+-]\d\.\d\d against the order - (1 tick\(s\) back|off the book until the flow calms down)|absorption on the (bid|ask): back to the best (bid|ask))$/);
  }
});

test("a step back puts the order a tick further from the touch, and it goes back when the hold is over", () => {
  const d = desk(23);
  const started = toxic(d, { offset_ticks: 0, toxicity: { enabled: true, retreat_ticks: 3 } });
  const sim = d.sim;
  const chase = sim.chases.find((c) => c.id === started.id);
  const m = sim.byCoin.get("HYPE");
  d.run(2);
  const plainTarget = sim.chaseTarget(chase, m);
  chase.toxState.level = 1;
  chase.toxState.until = sim.now + 10_000;
  assert.ok(Math.abs(plainTarget - sim.chaseTarget(chase, m) - 3 * m.tick) < m.tick / 2, "three ticks back");
  assert.equal(chaseOf(d, started.id).toxicity.ticks, 3);
  sim.now += 10_000;
  assert.equal(sim.toxLevel(chase), 0);
  assert.equal(sim.chaseTarget(chase, m), plainTarget, "back at the touch");
});

// ---------------------------------------------------------------------------------------------
// the Adaptive Slice of a Passive TWAP

const twapOf = (d, id) => d.sim.state().twaps.find((twap) => twap.id === id);

test("Adaptive Slice: the settings are checked in the core's words, defaults fill what is left out, and the task echoes them", () => {
  const d = desk(31);
  const ask = (adaptive, route = "/api/twap/start") => d.refused(route, { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive });
  assert.equal(ask({ depth_share: 0 }), "the depth share of a slice is above 0 and at most 1");
  assert.equal(ask({ depth_share: 1.01 }), "the depth share of a slice is above 0 and at most 1");
  assert.equal(ask({ depth_bps: 0 }), "the depth is read within 1 to 500 bps of the mid");
  assert.equal(ask({ depth_bps: 600 }), "the depth is read within 1 to 500 bps of the mid");
  assert.equal(ask({ min_interval_ms: 1000 }), "slices are at least 5 s apart, and the longest gap is at least the shortest");
  assert.equal(ask({ max_interval_ms: 4000 }), "slices are at least 5 s apart, and the longest gap is at least the shortest");
  assert.equal(ask({ max_slice_usd: 12.49 }), "a slice may be capped at $12.50 or more");
  assert.equal(ask({ pace_cap: 0.99 }), "a slice may run 1 to 20 times the even pace");
  assert.equal(ask({ pace_cap: 0 }), "a slice may run 1 to 20 times the even pace");
  assert.equal(ask({ pace_cap: -3 }), "a slice may run 1 to 20 times the even pace");
  assert.equal(ask({ pace_cap: 20.01 }), "a slice may run 1 to 20 times the even pace");
  assert.equal(ask({ pace_cap: 21 }), "a slice may run 1 to 20 times the even pace");
  assert.match(ask({ pace_cap: "four" }), /^adaptive\.pace_cap: invalid type: string "four", expected f64$/);
  assert.match(ask({ depth_share: "a quarter" }), /^adaptive\.depth_share: invalid type: string "a quarter", expected f64$/);
  assert.match(ask({ min_interval_ms: 5.5 }), /^adaptive\.min_interval_ms: invalid type: floating point `5.5`, expected u64$/);
  assert.match(ask(7), /^adaptive: invalid type: integer `7`, expected a map$/);
  assert.equal(adaptiveProblem({ depth_share: 0.25, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: 12.5, pace_cap: 4 }), null);
  // the two ends of the pace cap are allowed
  for (const pace_cap of [1, 20]) assert.equal(adaptiveProblem({ ...ADAPTIVE_DEFAULTS, pace_cap }), null);
  assert.equal(adaptiveProblem({ ...ADAPTIVE_DEFAULTS, pace_cap: NaN }), "a slice may run 1 to 20 times the even pace");
  // nothing was started by the refusals
  assert.deepEqual(d.sim.state().twaps, []);
  const full = twapOf(d, d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive: {} }).id);
  assert.deepEqual(full.adaptive, { depth_share: 0.25, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: null, pace_cap: 4 });
  const set = twapOf(d, d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive: { depth_share: 0.5, max_slice_usd: null, max_interval_ms: 20000 } }).id);
  assert.deepEqual(set.adaptive, { depth_share: 0.5, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 20000, max_slice_usd: null, pace_cap: 4 });
  assert.equal(twapOf(d, d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive: { pace_cap: 12.5 } }).id).adaptive.pace_cap, 12.5);
  assert.equal(twapOf(d, d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive: null }).id).adaptive, null);
  // the preview takes the settings and answers with the even schedule's numbers
  const preview = d.ok("/api/twap/preview", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive: { depth_share: 0.1 } });
  const even = d.ok("/api/twap/preview", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, mode: "strict_passive" });
  assert.deepEqual(preview, even, "the window of the duration, not the two minutes of the default mode");
  assert.ok(preview.slice_interval_ms < 60_000 && d.ok("/api/twap/preview", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5 }).slice_interval_ms > 60_000);
  assert.equal(full.slices, preview.slices, "the start has the preview's window");
  assert.equal(ask({ depth_share: 2 }, "/api/twap/preview"), "the depth share of a slice is above 0 and at most 1");
});

test("Adaptive Slice: each slice follows the book it is made on, the wait follows the lean of the book, and the task says what it was made of", () => {
  const d = desk(32);
  const started = d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 20_000, duration_min: 10, adaptive: { depth_share: 0.0005, depth_bps: 10, min_interval_ms: 8_000, max_interval_ms: 40_000 }, randomize: false });
  assert.equal(twapOf(d, started.id).adaptive_last, null, "nothing released yet");
  let releases = 0;
  let last = 0;
  const seen = [];
  for (let i = 0; i < 6 * TICKS_PER_MINUTE; i += 1) {
    d.sim.tick();
    const twap = twapOf(d, started.id);
    if (twap.slices_released === last) continue;
    last = twap.slices_released;
    releases += 1;
    const view = twap.adaptive_last;
    assert.deepEqual(Object.keys(view).sort(), ["depth_usd", "held_to_schedule", "interval_ms", "obi", "pace_capped", "slice_usd", "spread_bps", "urgency"]);
    assert.ok(view.depth_usd > 0);
    assert.ok(view.urgency >= -1 && view.urgency <= 1);
    // the slice is the share of the depth near the mid, 1 + urgency / 2 times, unless the duration made it larger
    const share = twap.adaptive.depth_share * view.depth_usd * (1 + 0.5 * view.urgency);
    if (!view.held_to_schedule) assert.ok(view.slice_usd <= Math.max(share, 12.5) + 10.5 + 1, `slice $${view.slice_usd} of a share of $${share}`);
    assert.ok(share <= twap.adaptive.depth_share * view.depth_usd * 1.5, "at most one and a half times the share of the depth");
    // the wait follows the lean of the book and the spread, inside the settings' limits
    assert.ok(view.interval_ms >= 8_000 && view.interval_ms <= 40_000);
    // the last slice has no next one; any other is due after the wait it worked out
    if (twap.next_slice_in_ms !== null) assert.equal(twap.next_slice_in_ms, view.interval_ms, "the next slice is due after the wait it worked out");
    assert.match(twap.events[0].text, /^slice \d+: [\d.]+ released \([\d.]+ of [\d.]+\), \d+% of \$\d+ shown near the mid, urgency [+-]\d\.\d\d(, raised to keep the duration|, held to the pace cap)?, next in \d+ s$/);
    seen.push(view);
  }
  assert.ok(releases >= 5, `${releases} slices`);
  assert.ok(new Set(seen.map((view) => view.interval_ms)).size > 1, "the wait is not one fixed number");
  // a book that leans toward the price leaving a buy makes the next slice come sooner than one that leans the other way
  const book = (bidSz, askSz) => ({ bids: [[100, bidSz], [99.99, bidSz]], asks: [[100.01, askSz], [100.02, askSz]] });
  const adaptive = { depth_share: 0.25, depth_bps: 10, min_interval_ms: 5_000, max_interval_ms: 60_000, max_slice_usd: null, pace_cap: 4 };
  // no pace given (0): the pace cap does not apply
  const toward = planAdaptive(book(900, 100), 100, true, adaptive, 20_000, 0, 0);
  const away = planAdaptive(book(100, 900), 100, true, adaptive, 20_000, 0, 0);
  assert.ok(toward.urgency > 0.5 && away.urgency < -0.5);
  assert.ok(toward.interval_ms < away.interval_ms, "sooner on the lean toward the price leaving the order");
  // the cap and the schedule: a cap holds a slice down, the even schedule never lets it fall behind
  assert.equal(planAdaptive(book(900, 100), 100, true, { ...adaptive, max_slice_usd: 50 }, 20_000, 0, 0).slice_usd, 50);
  const behind = planAdaptive(book(900, 100), 100, true, { ...adaptive, max_slice_usd: 50 }, 20_000, 0, 700);
  assert.deepEqual([behind.slice_usd, behind.held_to_schedule], [700, true]);
  assert.equal(planAdaptive(null, 100, true, adaptive, 20_000, 0, 0).slice_usd, 12.5, "no book: the least a slice may be");
});

test("Adaptive Slice: the pace cap holds a slice on a deep book to a multiple of the even pace over its gap, and the duration still wins when the task is behind", () => {
  const book = (size) => ({ bids: [[100, size], [99.99, size], [99.98, size]], asks: [[100.01, size], [100.02, size], [100.03, size]] });
  const adaptive = { depth_share: 0.25, depth_bps: 10, min_interval_ms: 5_000, max_interval_ms: 60_000, max_slice_usd: null, pace_cap: 4 };
  // $10,000 over 30 minutes; the book shows about $3,000,000 on a side
  const pace = 10_000 / (30 * 60_000);
  const deep = book(10_000);
  const open = planAdaptive(deep, 100, true, adaptive, 90_000, 0, 0);
  assert.ok(open.slice_usd > 100_000 && !open.pace_capped, "without a pace the book alone sizes the slice: the whole order and more");
  const held = planAdaptive(deep, 100, true, adaptive, 90_000, pace, 0);
  assert.equal(held.pace_capped, true);
  assert.ok(Math.abs(held.slice_usd - 4 * pace * held.interval_ms) < 1e-6, `4 times the even pace over the gap: ${held.slice_usd} for ${held.interval_ms} ms`);
  assert.ok(held.slice_usd < 10_000 / 4, "far from the whole order");
  assert.equal(held.held_to_schedule, false);
  assert.equal(held.interval_ms, open.interval_ms, "the cap does not move the gap");
  assert.equal(held.depth_usd, open.depth_usd);
  // a cap of 20 lets five times as much through, a cap of 1 only the even pace
  const wide = planAdaptive(deep, 100, true, { ...adaptive, pace_cap: 20 }, 90_000, pace, 0);
  assert.ok(wide.pace_capped && Math.abs(wide.slice_usd / held.slice_usd - 5) < 1e-9);
  const even = planAdaptive(deep, 100, true, { ...adaptive, pace_cap: 1 }, 90_000, pace, 0);
  assert.ok(Math.abs(even.slice_usd - pace * even.interval_ms) < 1e-6);
  // a book under the cap is untouched
  const thin = planAdaptive(book(5), 100, true, adaptive, 90_000, pace, 0);
  const thinOpen = planAdaptive(book(5), 100, true, adaptive, 90_000, 0, 0);
  assert.deepEqual(thin, thinOpen);
  assert.equal(thin.pace_capped, false);
  assert.ok(thin.slice_usd < 4 * pace * thin.interval_ms);
  // a pace that is zero or not a number is no pace
  for (const none of [0, -1, NaN, Infinity]) assert.deepEqual(planAdaptive(deep, 100, true, adaptive, 90_000, none, 0), open);
  // the most one slice may be worth comes first: a slice already under the cap is not "held"
  const small = planAdaptive(deep, 100, true, { ...adaptive, max_slice_usd: 50 }, 90_000, pace, 0);
  assert.deepEqual([small.slice_usd, small.pace_capped], [50, false]);
  // behind the schedule the duration wins: the slice is what the schedule is behind by, and it is said so, not "held"
  const late = planAdaptive(deep, 100, true, adaptive, 90_000, pace, 3_000);
  assert.deepEqual([late.slice_usd, late.held_to_schedule, late.pace_capped], [3_000, true, false]);
  // behind by less than the cap lets the slice stay the cap's
  const slightly = planAdaptive(deep, 100, true, adaptive, 90_000, pace, 100);
  assert.deepEqual([slightly.held_to_schedule, slightly.pace_capped], [false, true]);
  assert.ok(Math.abs(slightly.slice_usd - held.slice_usd) < 1e-6);
  // held to the cap, under the exchange's minimum: the minimum stays, and it is still said to be held
  const tiny = planAdaptive(deep, 100, true, adaptive, 90_000, 1e-9, 0);
  assert.deepEqual([tiny.slice_usd, tiny.pace_capped], [12.5, true]);
});

test("Adaptive Slice: on a deep book a TWAP is not one order: the pace cap keeps every slice to its multiple of the even pace, the wider cap lets more through", () => {
  // HYPE shows about $3,000,000 within 10 bps: a share of 100% is the whole order of $20,000 at once without the cap
  const first = (extra) => {
    const d = desk(36);
    const started = d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 20_000, duration_min: 10, randomize: false, adaptive: { depth_share: 1, ...extra } });
    d.run(3);
    const twap = twapOf(d, started.id);
    assert.ok(twap.slices_released >= 1, "a first slice");
    return { d, id: started.id, twap, view: twap.adaptive_last };
  };
  const pace = 20_000 / (10 * 60_000);
  const held = first({});
  assert.equal(held.twap.adaptive.pace_cap, 4);
  assert.equal(held.view.pace_capped, true);
  assert.equal(held.view.held_to_schedule, false);
  assert.ok(held.view.depth_usd > 1_000_000);
  // the slice is the cap over the gap, to a lot of the market and the lot grid
  assert.ok(held.view.slice_usd <= 4 * pace * held.view.interval_ms * 1.02, `slice $${held.view.slice_usd} over ${held.view.interval_ms} ms`);
  assert.ok(held.view.slice_usd < 20_000 / 3, "not the TWAP in one slice");
  assert.match(held.twap.events[0].text, /, held to the pace cap, next in \d+ s$/);
  assert.ok(Number(held.twap.released_sz) < Number(held.twap.total_sz) / 3, "most of the order is still to come");
  // a cap of 20: the same book, the same gap, more of the order in the first slice
  const wide = first({ pace_cap: 20 });
  assert.equal(wide.twap.adaptive.pace_cap, 20);
  assert.equal(wide.view.interval_ms, held.view.interval_ms);
  assert.ok(wide.view.slice_usd > held.view.slice_usd * 4, `${wide.view.slice_usd} against ${held.view.slice_usd}`);
  // every following slice stays within the cap too (unless the duration made it larger)
  let last = held.twap.slices_released;
  let capped = 0;
  for (let i = 0; i < 5 * TICKS_PER_MINUTE; i += 1) {
    held.d.sim.tick();
    const twap = twapOf(held.d, held.id);
    if (twap.slices_released === last) continue;
    last = twap.slices_released;
    const view = twap.adaptive_last;
    if (view.held_to_schedule) {
      assert.equal(view.pace_capped, false, "the duration is said, not the cap");
      assert.match(twap.events[0].text, /, raised to keep the duration, next in/);
      continue;
    }
    if (view.pace_capped) {
      capped += 1;
      assert.ok(view.slice_usd <= 4 * pace * view.interval_ms * 1.02 + 25, `slice $${view.slice_usd} over ${view.interval_ms} ms`);
    }
    assert.ok(view.slice_usd < 20_000 / 3);
  }
  assert.ok(capped >= 3, `${capped} slices held to the cap`);
});

test("Adaptive Slice: at the even pace (a cap of 1) the slices are the cap's, and the duration wins at the end: the last slice takes what is left and says so, not the cap", () => {
  const d = desk(37);
  const started = d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 2_500, duration_min: 3, randomize: false, adaptive: { depth_share: 1, pace_cap: 1 } });
  const pace = 2_500 / (3 * 60_000);
  let capped = 0;
  let raised = 0;
  let last = 0;
  for (let i = 0; i < 4 * TICKS_PER_MINUTE; i += 1) {
    d.sim.tick();
    const twap = twapOf(d, started.id);
    if (twap.slices_released !== last) {
      last = twap.slices_released;
      const view = twap.adaptive_last;
      assert.ok(!(view.held_to_schedule && view.pace_capped), "never both");
      if (view.held_to_schedule) {
        raised += 1;
        assert.match(twap.events[0].text, /, raised to keep the duration, next in/);
      } else if (view.pace_capped) {
        capped += 1;
        assert.ok(view.slice_usd <= pace * view.interval_ms * 1.05 + 25, `slice $${view.slice_usd} over ${view.interval_ms} ms`);
        assert.match(twap.events[0].text, /, held to the pace cap, next in/);
      }
    }
    if (twap.outcome) break;
  }
  const done = twapOf(d, started.id);
  assert.equal(done.outcome, "done", done.reason);
  assert.equal(done.released_sz, done.total_sz, "everything was released");
  assert.ok(capped >= 5, `${capped} slices at the even pace`);
  assert.ok(raised >= 1, "the last slice took what was left");
  assert.ok(done.elapsed_ms <= done.duration_ms);
});

test("Adaptive Slice: the duration holds, everything is released and filled by its end, even when the book would give far less", () => {
  const d = desk(33);
  // a cap of $15 on a $2,500 order over 3 minutes: the schedule has to override it
  const started = d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 2_500, duration_min: 3, adaptive: { max_slice_usd: 15 } });
  let raised = 0;
  let last = 0;
  for (let i = 0; i < 4 * TICKS_PER_MINUTE; i += 1) {
    d.sim.tick();
    const twap = twapOf(d, started.id);
    if (twap.slices_released !== last) {
      last = twap.slices_released;
      if (twap.adaptive_last.held_to_schedule) {
        raised += 1;
        assert.equal(twap.adaptive_last.pace_capped, false, "the duration is said, not the pace cap");
        assert.match(twap.events[0].text, /, raised to keep the duration, next in/);
      }
    }
    if (twap.outcome) break;
  }
  const done = twapOf(d, started.id);
  assert.equal(done.outcome, "done", done.reason);
  assert.equal(done.released_sz, done.total_sz, "everything was released");
  assert.equal(done.filled_sz, done.total_sz, "and filled");
  assert.ok(raised > 0, "the schedule raised slices above the cap");
  assert.ok(done.elapsed_ms <= done.duration_ms);
  assert.equal(done.slices, (3 * 60_000) / done.slice_interval_ms, "`slices` stays the even plan's count");
  assert.ok(done.slices_released >= 5, `${done.slices_released} slices`);
});

test("Adaptive Slice: CANCEL ALL, FLATTEN ALL and a cancel treat the task like any Passive TWAP", () => {
  for (const finish of [
    (d) => d.ok("/api/twap/cancel", { id: d.id }),
    (d) => d.ok("/api/cancel-all", {}),
    (d) => d.ok("/api/flatten-all", {}),
  ]) {
    const d = desk(34);
    const started = d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 4_000, duration_min: 8, adaptive: { max_slice_usd: 100 } });
    d.run(80);
    assert.ok(twapOf(d, started.id).slices_released >= 1);
    finish({ ...d, id: started.id });
    d.run(4);
    const twap = twapOf(d, started.id);
    assert.equal(twap.outcome, "canceled");
    assert.equal(twap.next_slice_in_ms, null);
    const slices = twap.slices_released;
    d.run(240);
    assert.equal(twapOf(d, started.id).slices_released, slices, "no slice after the cancel");
    assert.equal([...d.sim.rests.values()].filter((rest) => rest.owner.startsWith("twap#")).length, 0, "nothing of the task rests on the simulated exchange");
  }
});

test("Adaptive Slice on a split TWAP: a slice goes to the venues by their shares, like the even schedule's", () => {
  const d = desk(35);
  const started = d.ok("/api/twap/start", { coin: "xyz:NVDA", is_buy: true, usd: 3_000, duration_min: 4, split: true, adaptive: { max_slice_usd: 500 } });
  assert.deepEqual(started.venues, ["xyz:NVDA", "io:NVDA"]);
  d.run(6 * TICKS_PER_MINUTE);
  const twap = twapOf(d, started.id);
  assert.equal(twap.outcome, "done", twap.reason);
  assert.ok(Math.abs(twap.router.legs.reduce((sum, leg) => sum + Number(leg.filled_sz), 0) - Number(twap.filled_sz)) < 1e-9);
  assert.ok(twap.router.legs.every((leg) => Number(leg.share_sz) > 0), "each venue took a share");
});

// ---------------------------------------------------------------------------------------------
// the open interest profile

/** a recording of its own: one market, open interest and prints set by the test, stepped by hand */
function oiRecording() {
  const clock = { now: 0, live: true, prints: [], oi: 100 };
  const recording = new SimRecording({
    now: () => clock.now,
    live: () => clock.live,
    coins: () => ["X", "SPOT"],
    fresh: (coin) => (coin === "X" ? clock.prints : []),
    book: () => ({ bids: [[9, 1]], asks: [[11, 1]] }),
    oi: (coin) => (coin === "X" ? clock.oi : null),
    known: (coin) => coin === "X" || coin === "SPOT",
    refuse: (message) => {
      throw new Error(message);
    },
  });
  /** advance to `t`, with the prints of that tick and the open interest then */
  const at = (t, oi, prints = []) => {
    clock.now = t;
    clock.oi = oi;
    clock.prints = prints.map(([px, sz, buy]) => ({ t, px, sz, buy }));
    recording.step();
  };
  const read = (query = "") => recording.oiProfile(new URLSearchParams(`coin=X${query}`));
  return { recording, clock, at, read };
}

test("the open interest profile puts each interval's change on its price levels by what traded there, by the side that traded more", () => {
  const r = oiRecording();
  r.at(0, 100);
  // a rise of 10 with six bought at 10.2 and two sold at 10.7: new longs, 7.5 and 2.5 on the levels 10.0 and 10.5
  r.at(2_000, 100, [[10.2, 6, true], [10.7, 2, false]]);
  r.at(5_000, 110);
  // a fall of 6 with five sold at 9.8 and one bought at 10.1: longs closing, 5 and 1
  r.at(7_000, 110, [[9.8, 5, false], [10.1, 1, true]]);
  r.at(10_000, 104);
  // a rise of 5 with no trade: it has no price
  r.at(15_000, 109);
  // a fall of 4 with more buying: shorts closing
  r.at(17_000, 109, [[10.3, 4, true], [10.3, 1, false]]);
  r.at(20_000, 105);
  // a rise of 3 with more selling: new shorts
  r.at(22_000, 105, [[10.6, 1, true], [10.6, 3, false]]);
  r.at(25_000, 108);
  // no change at all, with trades: the volume is counted, nothing is added
  r.at(27_000, 108, [[10.1, 2, true]]);
  r.at(30_000, 108);
  const profile = r.read("&bucket=0.5");
  assert.equal(profile.bucket, 0.5);
  assert.equal(profile.intervals, 6);
  assert.equal(profile.skipped, 0);
  assert.equal(profile.unplaced_oi, 5);
  assert.equal(profile.truncated, false);
  assert.deepEqual(profile.levels.map((row) => row.level), [9.5, 10, 10.5], "lowest first");
  const expect = (level, want) => {
    const row = profile.levels.find((one) => one.level === level);
    const all = { new_longs: 0, new_shorts: 0, longs_closing: 0, shorts_closing: 0, ...want };
    for (const [key, value] of Object.entries(all)) assert.ok(Math.abs(row[key] - value) < 1e-9, `level ${level} ${key}: ${row[key]} is not ${value}`);
  };
  expect(9.5, { longs_closing: 5, volume: 5 });
  // 10.0: 7.5 new longs and the 6 bought and sold there in the first interval, 1 of longs closing (and its 1), the shorts closing of 4 (5 traded), and the flat interval's 2
  expect(10, { new_longs: 7.5, longs_closing: 1, shorts_closing: 4, volume: 6 + 1 + 5 + 2 });
  expect(10.5, { new_longs: 2.5, new_shorts: 3, volume: 2 + 4 });
  assert.equal(profile.totals.level, 0);
  assert.ok(Math.abs(profile.totals.volume - 25) < 1e-9);
  const sum = (key) => profile.levels.reduce((total, row) => total + row[key], 0);
  for (const key of ["new_longs", "new_shorts", "longs_closing", "shorts_closing", "volume"]) assert.ok(Math.abs(profile.totals[key] - sum(key)) < 1e-9, `the totals add up: ${key}`);
  assert.ok(Math.abs(profile.totals.new_longs - 10) < 1e-9);
  assert.ok(Math.abs(profile.totals.longs_closing - 6) < 1e-9);
  assert.ok(Math.abs(profile.totals.shorts_closing - 4) < 1e-9);
  assert.ok(Math.abs(profile.totals.new_shorts - 3) < 1e-9);
  // everything that changed is placed or unplaced: |changes| = 10 + 6 + 5 + 4 + 3
  assert.ok(Math.abs(sum("new_longs") + sum("new_shorts") + sum("longs_closing") + sum("shorts_closing") + profile.unplaced_oi - 28) < 1e-9);
  // the default bucket is 1, a bad one is 1 too
  assert.equal(r.read().bucket, 1);
  assert.equal(r.read("&bucket=0").bucket, 1);
  assert.equal(r.read("&bucket=1").levels.find((row) => row.level === 10).new_longs, 10, "one level for 10.2 and 10.7");
  assert.deepEqual(profile.coverage.intervals, [[0, 30_000]]);
  assert.equal(profile.coverage.first_ms, 0);
});

test("the open interest profile reads the window asked for, skips what the recording stopped in, and says what market has none", () => {
  const r = oiRecording();
  r.at(0, 100);
  r.at(3_000, 100, [[10, 2, true]]);
  r.at(5_000, 104);
  // the feed stops for 25 s: the interval over the gap is not read, and is counted
  r.clock.live = false;
  r.at(15_000, 104);
  r.at(25_000, 104);
  r.clock.live = true;
  r.at(30_000, 110, [[10, 5, true]]);
  r.at(32_000, 110);
  r.at(35_000, 112);
  const all = r.read();
  assert.equal(all.skipped, 1, "the interval over the gap");
  assert.equal(all.intervals, 2, "the interval before it and the one after");
  assert.ok(Math.abs(all.totals.new_longs - 4) < 1e-9 && Math.abs(all.unplaced_oi - 2) < 1e-9, "the 6 coins that rose over the gap are not in it");
  assert.deepEqual(all.coverage.intervals, [[0, 5_000], [30_000, 35_000]], "the recording says it stopped");
  // a window starts reading at the first sample inside it, with the last one before it as the start of its first interval
  const later = r.read("&from=31000");
  assert.equal(later.skipped, 0);
  assert.equal(later.intervals, 1);
  assert.equal(r.read("&from=29000").skipped, 1, "the sample before the window is where its first interval starts: here, over the gap");
  assert.equal(r.read("&to=5000").intervals, 1);
  assert.equal(r.read("&from=6000&to=14000").intervals, 0);
  // a perp that has no samples in the window has no profile; a spot pair has no open interest at all
  const spot = r.recording.oiProfile(new URLSearchParams("coin=SPOT"));
  assert.deepEqual([spot.intervals, spot.levels, spot.unplaced_oi], [0, [], 0]);
  assert.throws(() => r.recording.oiProfile(new URLSearchParams("coin=NOPE")), /unknown market NOPE/);
  assert.throws(() => r.recording.oiProfile(new URLSearchParams("")), /missing field `coin`/);
  assert.throws(() => r.recording.oiProfile(new URLSearchParams("coin=X&from=9&to=3")), /from is after to/);
});

test("the open interest profile holds at most two thousand price levels and says when it left some out", () => {
  const r = oiRecording();
  r.at(0, 100);
  r.at(1_000, 100, Array.from({ length: 2_100 }, (_, i) => [1 + i, 1, true]));
  r.at(5_000, 150);
  const profile = r.read();
  assert.equal(profile.levels.length, 2_000);
  assert.equal(profile.truncated, true);
});

test("the sandbox samples the open interest of each perp every 5 s and not of a spot pair, and the profile adds up to what the open interest did", () => {
  const d = desk(41);
  d.run(5 * TICKS_PER_MINUTE);
  const held = d.sim.recording.held.get("HYPE");
  assert.ok(held.oi.length >= 55, `${held.oi.length} samples in five minutes`);
  assert.ok(held.oi.every((sample, i) => i === 0 || sample.t - held.oi[i - 1].t >= 5_000 && sample.t - held.oi[i - 1].t < 5_200));
  assert.equal(d.sim.recording.held.get("@107").oi.length, 0, "a spot pair has none");
  const profile = d.read("/api/record/oi-profile?coin=HYPE&bucket=0.05");
  assert.equal(profile.skipped, 0);
  assert.equal(profile.intervals, held.oi.length - 1);
  assert.ok(profile.levels.length > 3);
  const sum = (key) => profile.levels.reduce((total, row) => total + row[key], 0);
  const changed = held.oi.slice(1).reduce((total, sample, i) => total + Math.abs(sample.oi - held.oi[i].oi), 0);
  const placed = sum("new_longs") + sum("new_shorts") + sum("longs_closing") + sum("shorts_closing");
  assert.ok(Math.abs(placed + profile.unplaced_oi - changed) < 1e-6 * Math.max(1, changed), `${placed} placed and ${profile.unplaced_oi} unplaced of ${changed}`);
  assert.ok(profile.levels.every((row, i, rows) => i === 0 || row.level > rows[i - 1].level), "lowest first");
  assert.equal(d.read("/api/record/oi-profile?coin=@107").intervals, 0);
});

// ---------------------------------------------------------------------------------------------
// Hyperliquid's 30-minute candles

test("bars of thirty minutes: on the half-hour grid, the forming one last, in the shape of every other width", () => {
  loadScriptEngineSync();
  const d = desk(51);
  d.run(400);
  const bars = d.ok("/api/script/bars", { coin: "HYPE", interval: "30m", bars: 120 });
  assert.equal(bars.market.interval, "30m");
  assert.equal(bars.time.length, 120);
  assert.ok(bars.time.every((t, i) => t % 1_800_000 === 0 && (i === 0 || t - bars.time[i - 1] === 1_800_000)));
  const now = d.sim.now;
  assert.equal(bars.time.at(-1), Math.floor(now / 1_800_000) * 1_800_000, "the last one is the half-hour in progress");
  assert.equal(bars.closed, bars.time.filter((t) => t + 1_800_000 <= now).length);
  assert.equal(bars.closed, 119);
  assert.ok(bars.high.every((high, i) => high >= bars.low[i] && high >= bars.open[i] && high >= bars.close[i] && bars.low[i] <= Math.min(bars.open[i], bars.close[i])));
  assert.ok(bars.volume.every((v) => v >= 0));
  assert.equal(d.ok("/api/script/bars", { coin: "HYPE", interval: "1h", bars: 50 }).market.interval, "1h");
  // the chart's feed takes the width too
  d.ok("/api/candles/watch", { coin: "HYPE", interval: "30m" });
  const init = d.messages.findLast((message) => message.t === "candles_init");
  assert.equal(init.interval, "30m");
  assert.ok(init.candles.every((candle, i) => candle.t % 1_800_000 === 0 && (i === 0 || candle.t - init.candles[i - 1].t === 1_800_000)));
  // the same bars for the same seed
  const again = desk(51);
  again.run(400);
  assert.deepEqual(again.ok("/api/script/bars", { coin: "HYPE", interval: "30m", bars: 120 }).close, bars.close);
  // a script runs over them like over any width
  assert.equal(d.ok("/api/script/run", { source: 'plot_line("c", sma(close, 5))', coin: "HYPE", interval: "30m", bars: 80 }).ok, true);
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "45m" }), 'unknown variant "45m", expected one of "1m", "5m", "15m", "30m", "1h", "4h", "1d"');
});
