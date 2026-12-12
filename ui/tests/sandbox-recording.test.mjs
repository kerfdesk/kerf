// The sandbox's recording of its own market data (`GET /api/record/*`), its price alerts
// (`POST /api/alerts`) and the further connections that carry the extra candle charts: the answers
// have the shapes and the semantics of the desk's core (crates/kerf/src/recorder.rs,
// core_alerts.rs), the coverage is honest, and nothing is read from anywhere but the simulator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SimRecording } from "../src/demo/recording.ts";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";
import { createSandbox } from "../src/demo/transport.ts";

const NOW = 1_795_800_000_000;
const COINS = ["HYPE", "BTC", "@107", "xyz:NVDA"];

/** A desk that streams into a list and collects every print of some markets itself, tick by tick. */
function desk(seed = 7, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const heard = new Map(COINS.map((coin) => [coin, []]));
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) {
      sim.tick();
      // a tick the feed is down for brings the desk nothing, so it records nothing
      if (sim.now < sim.feedDownUntil) continue;
      for (const coin of COINS) for (const print of sim.byCoin.get(coin).fresh) heard.get(coin).push({ t: print.t, px: print.px, sz: print.sz, buy: print.buy });
    }
  };
  const get = (path) => sim.request("GET", path);
  const read = (path) => {
    const answer = get(path);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  const refused = (answer) => {
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
    assert.equal(answer.body.ok, false);
    return answer.body.error;
  };
  return { sim, messages, heard, run, get, read, post, ok, refused };
}

const close = (a, b, what = "") => assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${what}: ${a} is not ${b}`);

/** The bars of `prints` by `interval`, summed the way the recorder sums them, one print after the other. */
function barsOf(prints, interval, bucket = 0) {
  const bars = new Map();
  for (const print of prints) {
    const t = Math.floor(print.t / interval) * interval;
    const bar = bars.get(t) ?? { t_ms: t, buy: 0, sell: 0, buy_usd: 0, sell_usd: 0, trades: 0, levels: new Map() };
    bars.set(t, bar);
    bar.trades += 1;
    bar[print.buy ? "buy" : "sell"] += print.sz;
    bar[print.buy ? "buy_usd" : "sell_usd"] += print.sz * print.px;
    if (bucket > 0) {
      const key = Math.floor(print.px / bucket + 1e-9);
      const level = bar.levels.get(key) ?? [0, 0];
      level[print.buy ? 0 : 1] += print.sz;
      bar.levels.set(key, level);
    }
  }
  return [...bars.values()].sort((a, b) => a.t_ms - b.t_ms);
}

// the recording of a desk of its own: a fake host, so the bounds can be reached in a test
function fakeHost(clock) {
  return {
    now: () => clock.now,
    live: () => clock.live !== false,
    coins: () => ["X"],
    fresh: () => clock.prints ?? [],
    book: () => ({ bids: [[99, 1]], asks: [[101, 2]] }),
    known: (coin) => coin === "X",
    refuse: (message) => {
      throw new Error(message);
    },
  };
}

test("the warm-up is not recorded: the recording starts at the first tick", () => {
  const d = desk();
  assert.deepEqual(d.read("/api/record/status"), {
    on: true,
    dir: "memory only, gone with this page",
    written: 0,
    dropped: 0,
    bytes: 0,
    ring_bytes: 67_108_864,
    segments: 0,
    first_ms: null,
    error: null,
    markets: {},
    // what Setup's size control reads (1.2.3): the disk the sandbox says is free, the rule's margin, the sizes offered, the measured day of one busy market
    free_bytes: 120 * 1024 ** 3,
    margin_bytes: 2 * 1024 ** 3,
    choices: [64 * 1024 ** 2, 1024 ** 3, 2 * 1024 ** 3, 5 * 1024 ** 3, 10 * 1024 ** 3, 20 * 1024 ** 3],
    market_day_bytes: 106_000_000,
    network: "mainnet",
  });
  const before = d.read("/api/record/flow?coin=HYPE&interval=1000");
  assert.deepEqual([before.bars, before.profile, before.coverage.intervals, before.coverage.first_ms], [[], [], [], null]);
  const started = d.sim.started;
  d.run(1);
  const first = d.sim.now;
  assert.equal(first, started + TICK_MS);
  const flow = d.read("/api/record/flow?coin=HYPE&from=0&interval=1000");
  assert.deepEqual(flow.coverage.intervals, [[first, first]]);
  assert.equal(flow.coverage.first_ms, first);
  d.run(400);
  const later = d.read("/api/record/flow?coin=HYPE&from=0&interval=1000");
  assert.ok(later.bars.length > 5);
  for (const bar of later.bars) assert.ok(bar.t_ms + 1000 > started, `a bar before the sandbox started: ${bar.t_ms} < ${started}`);
  assert.deepEqual(later.coverage.intervals, [[first, d.sim.now]], "the open stretch ends at the clock now");
  // the warm-up's prints (the market's own history) are not in it
  const t0 = Math.min(...d.read("/api/record/books?coin=HYPE&from=0").books.map((book) => book.t_ms));
  assert.equal(t0, first);
});

test("the flow is the sum of the prints the market made, bar by bar", () => {
  const d = desk();
  d.run(1500);
  for (const coin of COINS) {
    for (const interval of [1000, 10_000, 60_000]) {
      const flow = d.read(`/api/record/flow?coin=${encodeURIComponent(coin)}&from=0&interval=${interval}`);
      const own = barsOf(d.heard.get(coin), interval);
      assert.equal(flow.bars.length, own.length, `${coin} ${interval}: bars`);
      flow.bars.forEach((bar, i) => {
        assert.equal(bar.t_ms, own[i].t_ms);
        assert.equal(bar.trades, own[i].trades);
        for (const field of ["buy", "sell", "buy_usd", "sell_usd"]) close(bar[field], own[i][field], `${coin} ${interval} bar ${i} ${field}`);
        assert.deepEqual(bar.levels, [], "no bucket, no levels");
      });
      assert.deepEqual(flow.profile, []);
      assert.equal(flow.bucket, 0);
      assert.equal(flow.interval_ms, interval);
      assert.equal(flow.truncated, false);
      assert.equal(flow.dropped, 0);
    }
  }
  // only bars with a trade are listed, in time order
  const flow = d.read("/api/record/flow?coin=BTC&from=0&interval=1000");
  assert.ok(flow.bars.every((bar) => bar.trades > 0));
  assert.ok(flow.bars.every((bar, i) => i === 0 || bar.t_ms > flow.bars[i - 1].t_ms));
  // an aggressive buy is a "B" print: the selected market's tape says which side each print was
  const tape = d.messages.filter((message) => message.t === "tape" && message.coin === "HYPE").flatMap((message) => message.prints);
  const sold = d.heard.get("HYPE").filter((print) => !print.buy).length;
  assert.equal(tape.length, d.heard.get("HYPE").length, "every print reached the tape once");
  assert.equal(tape.filter((print) => print[3] === "A").length, sold);
});

test("a price bucket splits each bar and the range by level; the level is the bucket's lower edge", () => {
  const d = desk();
  d.run(1500);
  const bucket = 0.05;
  const flow = d.read(`/api/record/flow?coin=HYPE&from=0&interval=10000&bucket=${bucket}`);
  const own = barsOf(d.heard.get("HYPE"), 10_000, bucket);
  assert.equal(flow.bucket, bucket);
  assert.equal(flow.bars.length, own.length);
  const profile = new Map();
  flow.bars.forEach((bar, i) => {
    const expected = [...own[i].levels].sort((a, b) => a[0] - b[0]);
    assert.equal(bar.levels.length, expected.length, `bar ${i}: levels`);
    bar.levels.forEach(([level, buy, sell], j) => {
      const [key, [wantBuy, wantSell]] = expected[j];
      close(level, Math.round(key * bucket * 1e9) / 1e9, "level");
      close(buy, wantBuy, "level buy");
      close(sell, wantSell, "level sell");
      assert.ok(Math.abs(Math.round(level / bucket) * bucket - level) < 1e-9, `${level} is not on the ${bucket} grid`);
      const total = profile.get(level) ?? [0, 0];
      profile.set(level, [total[0] + buy, total[1] + sell]);
    });
    // the levels of a bar add up to the bar
    close(
      bar.levels.reduce((sum, level) => sum + level[1], 0),
      bar.buy,
      "levels' buy",
    );
    close(
      bar.levels.reduce((sum, level) => sum + level[2], 0),
      bar.sell,
      "levels' sell",
    );
  });
  assert.deepEqual(
    flow.profile.map((level) => level[0]),
    [...flow.profile.map((level) => level[0])].sort((a, b) => a - b),
    "lowest first",
  );
  assert.equal(flow.profile.length, profile.size);
  for (const [level, buy, sell] of flow.profile) {
    close(buy, profile.get(level)[0], `profile ${level} buy`);
    close(sell, profile.get(level)[1], `profile ${level} sell`);
  }
  // a price on the edge of a bucket belongs to the bucket above it, like the recorder's floor(px / bucket + 1e-9)
  const edge = new SimRecording(fakeHost({ now: 5000, prints: [{ t: 4900, px: 0.3, sz: 2, buy: true }] }));
  edge.step();
  assert.deepEqual(edge.flow(new URLSearchParams("coin=X&from=0&bucket=0.1")).profile, [[0.3, 2, 0]]);
});

test("bars are aligned to the interval since the epoch; under a second it is a second; none is the default minute", () => {
  const d = desk();
  d.run(900);
  const minute = d.read("/api/record/flow?coin=BTC&from=0");
  assert.equal(minute.interval_ms, 60_000);
  assert.ok(minute.bars.every((bar) => bar.t_ms % 60_000 === 0));
  const tiny = d.read("/api/record/flow?coin=BTC&from=0&interval=250");
  assert.equal(tiny.interval_ms, 1000);
  assert.ok(tiny.bars.every((bar) => bar.t_ms % 1000 === 0));
  const odd = d.read("/api/record/flow?coin=BTC&from=0&interval=7000");
  assert.ok(odd.bars.every((bar) => bar.t_ms % 7000 === 0));
  // the same prints in any interval: the totals agree
  const sum = (flow) => flow.bars.reduce((s, bar) => s + bar.buy + bar.sell, 0);
  close(sum(minute), sum(tiny), "total size");
  assert.equal(
    minute.bars.reduce((s, bar) => s + bar.trades, 0),
    d.heard.get("BTC").length,
  );
  // a bucket of nothing, a negative or a word
  assert.equal(d.read("/api/record/flow?coin=BTC&from=0&bucket=0").bucket, 0);
  assert.match(d.refused(d.get("/api/record/flow?coin=BTC&bucket=-1")), /bucket must be a number of zero or more/);
  assert.match(d.refused(d.get("/api/record/flow?coin=BTC&interval=abc")), /interval must be a number/);
});

test("the window: the last 24 h ending now by default, a range clips the prints, a backwards one is refused", () => {
  const d = desk();
  d.run(800);
  const whole = d.read("/api/record/flow?coin=ETH");
  assert.equal(whole.to_ms, d.sim.now);
  assert.equal(whole.from_ms, d.sim.now - 86_400_000);
  const half = d.sim.now - 400 * TICK_MS;
  const later = d.read(`/api/record/flow?coin=ETH&from=${half}`);
  const count = (flow) => flow.bars.reduce((sum, bar) => sum + bar.trades, 0);
  assert.equal(count(whole), d.heard.get("ETH")?.length ?? count(whole));
  assert.ok(count(later) > 0 && count(later) < count(whole), "a range keeps only its prints");
  const own = d.sim.byCoin.get("ETH").prints.filter((print) => print.t >= half).length;
  assert.equal(count(later), own);
  const none = d.read(`/api/record/flow?coin=ETH&from=${d.sim.now + 1000}&to=${d.sim.now + 2000}`);
  assert.deepEqual(none.bars, []);
  assert.equal(d.refused(d.get(`/api/record/flow?coin=ETH&from=${d.sim.now}&to=${d.sim.now - 1}`)), "from is after to");
  assert.match(d.refused(d.get("/api/record/flow")), /missing field `coin`/);
  assert.equal(d.refused(d.get("/api/record/flow?coin=NOPE")), "unknown market NOPE");
  assert.equal(d.refused(d.get("/api/record/books?coin=NOPE")), "unknown market NOPE");
  assert.equal(d.refused(d.get(`/api/record/books?coin=ETH&from=${d.sim.now}&to=1`)), "from is after to");
});

test("the books: 20 levels a side, the very books the desk streamed, once a second", () => {
  const d = desk();
  d.run(400);
  const flow = d.read("/api/record/books?coin=HYPE&from=0");
  assert.equal(flow.step_ms, 1000);
  assert.equal(flow.truncated, false);
  assert.ok(flow.books.length >= 49 && flow.books.length <= 51, `${flow.books.length} books in 50 s`);
  const streamed = new Map(d.messages.filter((message) => message.t === "book" && message.coin === "HYPE").map((message) => [message.time, message]));
  for (const book of flow.books) {
    assert.equal(book.bids.length, 20);
    assert.equal(book.asks.length, 20);
    assert.ok(book.bids.every((level, i) => i === 0 || level[0] < book.bids[i - 1][0]), "bids fall");
    assert.ok(book.asks.every((level, i) => i === 0 || level[0] > book.asks[i - 1][0]), "asks rise");
    assert.ok(book.bids[0][0] < book.asks[0][0]);
    const heard = streamed.get(book.t_ms);
    assert.ok(heard, `the book at ${book.t_ms} was never streamed`);
    assert.deepEqual(
      book.bids,
      heard.bids.map(([px, sz]) => [Number(px), Number(sz)]),
    );
    assert.deepEqual(
      book.asks,
      heard.asks.map(([px, sz]) => [Number(px), Number(sz)]),
    );
  }
  assert.ok(flow.books.every((book, i) => i === 0 || book.t_ms - flow.books[i - 1].t_ms >= 1000));
  // a step keeps the first book of each step; under a second it is a second
  const coarse = d.read("/api/record/books?coin=HYPE&from=0&step=10000");
  assert.equal(coarse.step_ms, 10_000);
  assert.deepEqual(
    coarse.books.map((book) => Math.floor(book.t_ms / 10_000)),
    [...new Set(flow.books.map((book) => Math.floor(book.t_ms / 10_000)))],
  );
  assert.equal(d.read("/api/record/books?coin=HYPE&from=0&step=5").step_ms, 1000);
  // a limit keeps the newest
  const newest = d.read("/api/record/books?coin=HYPE&from=0&limit=3");
  assert.equal(newest.truncated, true);
  assert.deepEqual(
    newest.books.map((book) => book.t_ms),
    flow.books.slice(-3).map((book) => book.t_ms),
  );
  assert.equal(d.read("/api/record/books?coin=HYPE&from=0&limit=0").books.length, 1, "at least one");
  assert.deepEqual(d.read(`/api/record/books?coin=HYPE&from=${d.sim.now + 1}&to=${d.sim.now + 9}`).books, []);
});

test("a reconnect drill leaves a real hole: no coverage, no prints, no books in it, and a book at once when it ends", () => {
  const d = desk();
  d.run(120);
  const lastLive = d.sim.now;
  d.ok("/api/drill/reconnect");
  const until = d.sim.feedDownUntil;
  d.run(Math.ceil(3000 / TICK_MS) + 40);
  const back = d.read("/api/record/flow?coin=HYPE&from=0&interval=1000");
  assert.equal(back.coverage.intervals.length, 2);
  const [[from1, to1], [from2, to2]] = back.coverage.intervals;
  assert.equal(to1, lastLive, "the first stretch ends at the last tick it recorded");
  assert.ok(from2 >= until, "the second starts when market data is back");
  assert.ok(from2 - to1 >= 3000, `a hole of ${from2 - to1} ms`);
  assert.equal(to2, d.sim.now);
  assert.ok(from1 < to1);
  // what the market printed while the desk was blind is not in the recording
  assert.equal(
    back.bars.reduce((sum, bar) => sum + bar.trades, 0),
    d.heard.get("HYPE").length,
  );
  const blind = d.sim.byCoin.get("HYPE").prints.filter((print) => print.t > to1 && print.t < from2);
  assert.ok(blind.length > 0, "the market did print during the drill");
  const own = barsOf(d.heard.get("HYPE"), 1000);
  assert.equal(back.bars.length, own.length);
  const books = d.read("/api/record/books?coin=HYPE&from=0").books;
  assert.ok(books.every((book) => book.t_ms <= to1 || book.t_ms >= from2), "no book inside the hole");
  assert.ok(
    books.some((book) => book.t_ms === from2),
    "a book as soon as market data is back",
  );
  assert.deepEqual(d.read("/api/record/books?coin=HYPE&from=0").coverage.intervals, back.coverage.intervals);
});

test("lost records are counted where they were lost, and only for a range that contains the loss", () => {
  const d = desk();
  d.run(200);
  d.sim.dropRecords(7);
  const at = d.sim.now;
  d.run(200);
  d.sim.dropRecords(3);
  const later = d.sim.now;
  d.run(100);
  const dropped = (query) => d.read(`/api/record/flow?coin=HYPE&interval=1000&${query}`).dropped;
  assert.equal(dropped("from=0"), 10);
  assert.equal(dropped(`from=0&to=${at}`), 7);
  assert.equal(dropped(`from=${at}&to=${later}`), 10);
  assert.equal(dropped(`from=${at + 1}&to=${later + 1}`), 3);
  assert.equal(dropped(`from=0&to=${at - 2000}`), 0, "a range that ended before it");
  assert.equal(dropped(`from=${later + 1}`), 0, "a range that began after it");
  // the real writer counts a loss for the files it flushes after the range's end: a second of margin
  assert.equal(dropped(`from=0&to=${at - 500}`), 7);
  assert.equal(d.read(`/api/record/books?coin=HYPE&from=0`).coverage.first_ms, d.read("/api/record/status").first_ms);
  assert.equal(d.read("/api/record/status").dropped, 10);
  assert.equal(d.sim.state().recording.dropped, 10);
  d.sim.dropRecords(0);
  d.sim.dropRecords(-4);
  assert.equal(d.read("/api/record/status").dropped, 10, "nothing is lost by a count of nothing");
});

test("at most 5,000 bars: the later bars are left out and the read says so", () => {
  const clock = { now: 1_000_000, prints: [] };
  const rec = new SimRecording(fakeHost(clock), 40_000);
  for (let i = 0; i < 5100; i += 1) {
    clock.now += 1000;
    clock.prints = [{ t: clock.now, px: 100, sz: 1, buy: i % 2 === 0 }];
    rec.step();
  }
  const flow = rec.flow(new URLSearchParams("coin=X&from=0&interval=1000"));
  assert.equal(flow.bars.length, 5000);
  assert.equal(flow.truncated, true);
  assert.equal(flow.bars[0].t_ms, 1_001_000, "the first bars stay");
  assert.equal(flow.bars.at(-1).t_ms, 1_000_000 + 5000 * 1000);
  const coarse = rec.flow(new URLSearchParams("coin=X&from=0&interval=60000"));
  assert.equal(coarse.truncated, false);
  assert.equal(
    coarse.bars.reduce((sum, bar) => sum + bar.trades, 0),
    5100,
  );
  // bars already open keep taking trades after the cap
  const books = rec.books(new URLSearchParams("coin=X&from=0&limit=20000"));
  assert.equal(books.books.length, 5100);
  assert.equal(books.truncated, false);
  assert.equal(rec.books(new URLSearchParams("coin=X&from=0&limit=99999")).books.length, 5100, "at most 20,000");
});

test("bounded memory: the oldest records go, and the coverage and the first record move up with them", () => {
  const clock = { now: 10_000, prints: [] };
  const rec = new SimRecording(fakeHost(clock), 100);
  const started = clock.now + 125;
  for (let i = 0; i < 400; i += 1) {
    clock.now += 125;
    clock.prints = [{ t: clock.now, px: 100 + (i % 5), sz: 1, buy: true }];
    rec.step();
  }
  const status = rec.status();
  assert.ok(status.first_ms > started, `first record ${status.first_ms} is not later than the start ${started}`);
  assert.ok(status.markets.X <= 100);
  const flow = rec.flow(new URLSearchParams("coin=X&from=0&interval=1000"));
  assert.equal(flow.coverage.intervals.length, 1);
  const [from, to] = flow.coverage.intervals[0];
  assert.ok(from > started, "coverage no longer claims what was dropped");
  assert.ok(from <= flow.coverage.first_ms, "and not later than the first record held");
  assert.equal(to, clock.now);
  assert.equal(flow.coverage.first_ms, status.first_ms);
  assert.equal(
    flow.bars.reduce((sum, bar) => sum + bar.trades, 0),
    status.markets.X,
  );
  assert.ok(flow.bars.every((bar) => bar.t_ms + 1000 > from));
  const books = rec.books(new URLSearchParams("coin=X&from=0"));
  assert.ok(books.books.every((book) => book.t_ms >= from));
  assert.equal(rec.state().dropped, 0, "dropping the oldest is not losing records");
});

test("the status counts what is held and state.recording carries the same without the markets", () => {
  const d = desk();
  d.run(1200);
  const status = d.read("/api/record/status");
  const recording = d.sim.state().recording;
  const { markets, free_bytes, margin_bytes, choices, market_day_bytes, network, ...counters } = status;
  assert.deepEqual(recording, counters);
  assert.deepEqual(Object.keys(status), ["on", "dir", "written", "dropped", "bytes", "ring_bytes", "segments", "first_ms", "error", "markets", "free_bytes", "margin_bytes", "choices", "market_day_bytes", "network"]);
  assert.equal(status.on, true);
  assert.equal(status.error, null);
  assert.equal(status.ring_bytes, 64 * 1024 * 1024);
  assert.equal(status.first_ms, d.sim.started + TICK_MS);
  for (const coin of COINS) assert.equal(markets[coin], d.heard.get(coin).length, `${coin}: trades held`);
  assert.deepEqual(Object.keys(markets), [...Object.keys(markets)].sort(), "markets in name order");
  // a print or a book of the whole universe: written = trades + books
  const trades = Object.values(markets).reduce((sum, n) => sum + n, 0);
  const marketCount = d.messages.find((message) => message.t === "markets").markets.length;
  assert.equal(marketCount, Object.keys(markets).length);
  const books = Math.round(marketCount * (1200 / 8));
  assert.ok(Math.abs(status.written - (trades + books)) <= marketCount, `written ${status.written}, trades ${trades} and about ${books} books`);
  assert.ok(status.bytes > 0 && status.bytes < status.ring_bytes);
  assert.ok(status.segments >= 1);
  const before = status.written;
  d.run(80);
  assert.ok(d.read("/api/record/status").written > before);
});

test("the state carries the recording, the price alerts and the reference feeds (off)", () => {
  const d = desk();
  d.run(4);
  const state = d.messages.findLast((message) => message.t === "state");
  assert.equal(state.recording.on, true);
  assert.deepEqual(state.price_alerts, []);
  assert.deepEqual(state.reference, { allowed: false });
  assert.deepEqual(state.reference_contacted, []);
  d.ok("/api/alerts", { coin: "HYPE", px: 1000 });
  const next = d.messages.findLast((message) => message.t === "state");
  assert.equal(next.price_alerts.length, 1, "a command is followed by a state");
  assert.deepEqual(Object.keys(next.price_alerts[0]), ["id", "coin", "px", "way", "note", "created_ms", "fired_ms", "fired_px"]);
});

const markOf = (d, coin) => d.sim.snap(d.sim.byCoin.get(coin), d.sim.byCoin.get(coin).mid);
const jump = (d, coin, factor) => {
  d.sim.groups.get(d.sim.byCoin.get(coin).group).u *= factor;
};

test("an alert is refused for an unknown market, a price that is no price, or a level the price is through", () => {
  const d = desk();
  d.run(8);
  assert.equal(d.refused(d.post("/api/alerts", { coin: "NOPE", px: 5 })), "unknown market NOPE");
  for (const px of [0, -3, Number.NaN, "word", null, undefined]) assert.equal(d.refused(d.post("/api/alerts", { coin: "HYPE", px })), "an alert needs a price above zero", `px ${String(px)}`);
  const mark = markOf(d, "HYPE");
  assert.equal(d.refused(d.post("/api/alerts", { coin: "HYPE", px: mark, way: "up" })), `the price (${mark}) is already at or above ${mark}: the alert would fire at once`);
  assert.equal(d.refused(d.post("/api/alerts", { coin: "HYPE", px: mark * 0.9, way: "up" })), `the price (${mark}) is already at or above ${mark * 0.9}: the alert would fire at once`);
  assert.equal(d.refused(d.post("/api/alerts", { coin: "HYPE", px: mark, way: "down" })), `the price (${mark}) is already at or below ${mark}: the alert would fire at once`);
  assert.equal(d.refused(d.post("/api/alerts", { coin: "HYPE", px: mark * 1.1, way: "down" })), `the price (${mark}) is already at or below ${mark * 1.1}: the alert would fire at once`);
  assert.match(d.refused(d.post("/api/alerts", { coin: "HYPE", px: mark * 1.1, way: "sideways" })), /way is "up" or "down"/);
  assert.deepEqual(d.sim.state().price_alerts, [], "a refusal sets nothing");
  // left out, the way follows the level: a level at the price now is up, and is through at once
  assert.equal(d.refused(d.post("/api/alerts", { coin: "HYPE", px: mark })), `the price (${mark}) is already at or above ${mark}: the alert would fire at once`);
});

test("the way is up for a level above the price, down for one below, and is what it was asked for", () => {
  const d = desk();
  d.run(8);
  const mark = markOf(d, "ETH");
  const up = d.ok("/api/alerts", { coin: "ETH", px: mark * 1.02 });
  const down = d.ok("/api/alerts", { coin: "ETH", px: mark * 0.98 });
  assert.equal(up.way, "up");
  assert.equal(down.way, "down");
  assert.equal(d.ok("/api/alerts", { coin: "ETH", px: mark * 1.03, way: "up" }).way, "up");
  assert.equal(d.ok("/api/alerts", { coin: "ETH", px: mark * 0.97, way: "down" }).way, "down");
  const listed = d.sim.state().price_alerts;
  assert.deepEqual(
    listed.map((alert) => alert.way),
    ["up", "down", "up", "down"],
  );
  assert.deepEqual(
    listed.map((alert) => alert.id),
    [up.id, down.id, up.id + 2, up.id + 3],
    "in the order set",
  );
  for (const alert of listed) {
    assert.equal(alert.coin, "ETH");
    assert.equal(alert.fired_ms, null);
    assert.equal(alert.fired_px, null);
    assert.equal(alert.note, "");
    assert.equal(alert.created_ms, d.sim.now);
  }
  // the ids are the simulator's own: the next engine takes the next number
  const chase = d.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 500, offset_ticks: 0 });
  assert.equal(chase.id, up.id + 4);
});

test("an alert fires once at its level, says so with its note, and stays listed as fired", () => {
  const d = desk();
  d.run(8);
  const mark = markOf(d, "HYPE");
  const level = Number((mark * 1.01).toFixed(2));
  const { id } = d.ok("/api/alerts", { coin: "HYPE", px: level, note: "the range high" });
  const other = d.ok("/api/alerts", { coin: "HYPE", px: Number((mark * 0.99).toFixed(2)) });
  d.run(40);
  assert.equal(d.sim.state().price_alerts.find((alert) => alert.id === id).fired_ms, null, "the price has not got there");
  const critical = () => d.sim.state().alerts.filter((alert) => alert.level === "critical");
  assert.equal(critical().length, 0);
  jump(d, "HYPE", 1.02);
  d.sim.tick();
  const fired = d.sim.state().price_alerts.find((alert) => alert.id === id);
  assert.equal(fired.fired_ms, d.sim.now);
  assert.ok(fired.fired_px >= level, `fired at ${fired.fired_px} for a level of ${level}`);
  assert.equal(fired.fired_px, markOf(d, "HYPE"));
  const alerts = critical();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].coin, "HYPE");
  assert.equal(alerts[0].message, `price alert: HYPE rose to ${level} (${fired.fired_px}) - the range high`);
  assert.equal(d.sim.state().price_alerts.find((alert) => alert.id === other.id).fired_ms, null, "the one below waits");
  // once: more ticks beyond the level raise nothing, and the alert stays in the list
  d.run(80);
  assert.equal(critical().length, 1);
  assert.equal(d.sim.state().price_alerts.filter((alert) => alert.fired_ms !== null).length, 1);
  assert.equal(d.sim.state().price_alerts.find((alert) => alert.id === id).fired_ms, fired.fired_ms, "not fired again");
  // the one below fires when the price falls through it, with no note and the way in the words
  jump(d, "HYPE", 0.9);
  d.sim.tick();
  const down = critical()[0];
  assert.match(down.message, new RegExp(`^price alert: HYPE fell to ${Number((mark * 0.99).toFixed(2))} \\(`));
  assert.doesNotMatch(down.message, / - /);
  assert.equal(critical().length, 2);
});

test("a spot pair is watched on its book mid and named as the pair", () => {
  const d = desk();
  d.run(8);
  const m = d.sim.byCoin.get("@107");
  const mid = (m.bid + m.ask) / 2;
  const { id, way } = d.ok("/api/alerts", { coin: "@107", px: Number((mid * 1.01).toFixed(3)) });
  assert.equal(way, "up");
  assert.equal(d.refused(d.post("/api/alerts", { coin: "@107", px: mid, way: "down" })), `the price (${mid}) is already at or below ${mid}: the alert would fire at once`);
  jump(d, "@107", 1.02);
  d.sim.tick();
  const alert = d.sim.state().price_alerts.find((a) => a.id === id);
  assert.notEqual(alert.fired_ms, null);
  assert.equal(alert.fired_px, (m.bid + m.ask) / 2);
  assert.match(d.sim.state().alerts[0].message, /^price alert: HYPE\/USDC rose to /);
});

test("a market with its feed down fires nothing until it is back", () => {
  const d = desk();
  d.run(8);
  const mark = markOf(d, "SOL");
  const { id } = d.ok("/api/alerts", { coin: "SOL", px: Number((mark * 1.01).toFixed(2)) });
  d.ok("/api/drill/reconnect");
  jump(d, "SOL", 1.03);
  d.run(8);
  assert.equal(d.sim.state().price_alerts.find((alert) => alert.id === id).fired_ms, null, "market data is down");
  d.run(Math.ceil(3000 / TICK_MS));
  assert.notEqual(d.sim.state().price_alerts.find((alert) => alert.id === id).fired_ms, null);
});

test("an alert is removed by its id, fired or waiting; a second removal finds nothing", () => {
  const d = desk();
  d.run(8);
  const mark = markOf(d, "BTC");
  const a = d.ok("/api/alerts", { coin: "BTC", px: mark * 1.05 });
  const b = d.ok("/api/alerts", { coin: "BTC", px: mark * 0.5 });
  assert.deepEqual(d.ok("/api/alerts/remove", { id: a.id }), { id: a.id });
  assert.deepEqual(
    d.sim.state().price_alerts.map((alert) => alert.id),
    [b.id],
  );
  assert.equal(d.refused(d.post("/api/alerts/remove", { id: a.id })), "no such alert");
  assert.equal(d.refused(d.post("/api/alerts/remove", { id: 9999 })), "no such alert");
  assert.equal(d.refused(d.post("/api/alerts/remove", {})), "no such alert");
  jump(d, "BTC", 0.4);
  d.sim.tick();
  assert.notEqual(d.sim.state().price_alerts[0].fired_ms, null);
  d.ok("/api/alerts/remove", { id: b.id });
  assert.deepEqual(d.sim.state().price_alerts, []);
});

test("64 alerts are kept at once, fired ones included, and the note is cut to 120 characters", () => {
  const d = desk();
  d.run(8);
  const mark = markOf(d, "DOGE");
  const ids = [];
  for (let i = 0; i < 64; i += 1) ids.push(d.ok("/api/alerts", { coin: "DOGE", px: mark * (1.2 + i * 0.01) }).id);
  assert.equal(d.refused(d.post("/api/alerts", { coin: "DOGE", px: mark * 2 })), "64 alerts are kept already: remove one first");
  assert.equal(d.sim.state().price_alerts.length, 64);
  d.ok("/api/alerts/remove", { id: ids[10] });
  const note = "é".repeat(130);
  const { id } = d.ok("/api/alerts", { coin: "DOGE", px: mark * 2, note });
  assert.equal(Array.from(d.sim.state().price_alerts.find((alert) => alert.id === id).note).length, 120);
  // the cap does not apply to an unknown market first: the market is checked before it
  assert.equal(d.refused(d.post("/api/alerts", { coin: "NOPE", px: 5 })), "unknown market NOPE");
});

// What every connection is sent when it starts, besides what it asked for: its number and the desk's look (the `theme` message: a
// window of the page is themed from its first frame, as the real core's resync does). Nothing else comes unasked.
const AT_START = ["connection", "theme"];

test("a further connection has its own number and one candle chart of its own", () => {
  const d = desk();
  const side = [];
  const other = [];
  const id = d.sim.attachSide((message) => side.push(message));
  const second = d.sim.attachSide((message) => other.push(message));
  assert.ok(id > 1 && second === id + 1, "numbers from the same count as the page's own connection");
  assert.deepEqual(side.map((message) => message.t), AT_START, "it hears its number and the desk's look, and nothing else");
  assert.deepEqual(side[0], { t: "connection", id });
  d.ok("/api/candles/watch", { coin: "BTC", interval: "5m", connection: id });
  d.ok("/api/candles/watch", { coin: "ETH", interval: "1h", connection: second });
  const init = (list) => list.filter((message) => message.t === "candles_init");
  assert.equal(init(side).length, 1);
  assert.deepEqual([init(side)[0].coin, init(side)[0].interval, init(side)[0].candles.length], ["BTC", "5m", 360]);
  assert.deepEqual([init(other)[0].coin, init(other)[0].interval], ["ETH", "1h"]);
  // the page's own chart is not touched, and a watch of its own market keeps going
  assert.equal(
    d.messages.filter((message) => message.t === "candles_init").length,
    0,
    "no history for the page's own chart: it asked for none",
  );
  d.ok("/api/candles/watch", { coin: "SOL", interval: "1m", connection: 1 });
  assert.equal(d.messages.filter((message) => message.t === "candles_init").length, 1);
  assert.equal(init(side).length, 1);
  d.run(8);
  const candles = (list) => list.filter((message) => message.t === "candle");
  assert.equal(candles(side).length, 2, "the live candle every fourth tick");
  assert.ok(candles(side).every((message) => message.coin === "BTC" && message.interval === "5m" && message.cs.length === 2));
  assert.ok(candles(other).every((message) => message.coin === "ETH" && message.interval === "1h"));
  assert.ok(candles(other).length === 2);
  assert.ok(
    d.messages.filter((message) => message.t === "candle").every((message) => message.coin === "SOL" && message.interval === "1m"),
    "the page's own chart hears only its own market",
  );
  assert.deepEqual(
    side.map((message) => message.t).filter((t) => t !== "candle" && t !== "candles_init" && !AT_START.includes(t)),
    [],
    "nothing but candles reaches a further connection",
  );
  // an unknown connection is the page's own chart, as before
  d.ok("/api/candles/watch", { coin: "XRP", interval: "15m", connection: 99 });
  assert.equal(d.messages.findLast((message) => message.t === "candles_init").coin, "XRP");
  assert.equal(init(side).length, 1);
  // stopped: no more candles; the other keeps its own
  d.ok("/api/candles/watch", { coin: null, interval: "5m", connection: id });
  const heard = side.length;
  const heardOther = other.length;
  d.run(8);
  assert.equal(side.length, heard);
  assert.ok(other.length > heardOther);
  // an unknown market is refused on a further connection too
  assert.equal(d.refused(d.post("/api/candles/watch", { coin: "NOPE", interval: "1m", connection: second })), "unknown market NOPE");
  d.sim.detachSide(second);
  const left = other.length;
  d.run(8);
  assert.equal(other.length, left, "a connection that closed hears nothing more");
});

test("a further socket of the sandbox is a connection of the same desk, and closing it ends its chart", async () => {
  const sandbox = createSandbox({ seed: 5, frozen: true });
  const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
  const connect = async () => {
    const heard = [];
    const events = [];
    const socket = sandbox.transport.socket("ws://sandbox/ws");
    socket.onopen = () => events.push("open");
    socket.onclose = () => events.push("close");
    socket.onmessage = (event) => heard.push(JSON.parse(event.data));
    await wait();
    return { socket, heard, events };
  };
  const primary = await connect();
  const desk = sandbox.desk();
  assert.ok(desk);
  assert.ok(primary.heard.some((message) => message.t === "hello"));
  const side = await connect();
  assert.equal(sandbox.desk(), desk, "no new desk for a further socket");
  assert.deepEqual(side.events, ["open"]);
  assert.deepEqual(side.heard.map((message) => message.t), AT_START);
  assert.deepEqual(side.heard[0], { t: "connection", id: 2 });
  assert.equal(typeof side.socket.close, "function");
  const further = await connect();
  assert.deepEqual(further.heard.map((message) => message.t), AT_START);
  assert.deepEqual(further.heard[0], { t: "connection", id: 3 });
  sandbox.post("/api/candles/watch", { coin: "ETH", interval: "5m", connection: 2 });
  sandbox.post("/api/candles/watch", { coin: "SOL", interval: "1m", connection: 3 });
  sandbox.run(8);
  assert.deepEqual(
    side.heard.map((message) => message.t),
    [...AT_START, "candles_init", "candle", "candle"],
  );
  assert.equal(side.heard[2].coin, "ETH");
  assert.equal(further.heard[2].coin, "SOL");
  assert.ok(primary.heard.every((message) => message.t !== "candles_init"), "the page's own connection asked for no chart");
  side.socket.close();
  assert.deepEqual(side.events, ["open", "close"]);
  const after = side.heard.length;
  sandbox.run(8);
  assert.equal(side.heard.length, after);
  assert.ok(further.heard.length > 4);
  side.socket.close();
  assert.deepEqual(side.events, ["open", "close"], "closed once");
  // the page's own connection goes (QUIT ENGINE): the further ones go with it, and the next socket starts a new desk
  sandbox.post("/api/quit");
  await wait();
  assert.deepEqual(further.events, ["open", "close"]);
  assert.deepEqual(primary.events, ["open", "close"]);
  assert.equal(sandbox.desk(), null);
  const again = await connect();
  assert.notEqual(sandbox.desk(), desk);
  assert.ok(again.heard.some((message) => message.t === "hello"), "a new page connection");
  again.socket.onclose = null;
});
