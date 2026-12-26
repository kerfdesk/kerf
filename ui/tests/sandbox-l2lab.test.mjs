// The sandbox's L2 Replay Lab (src/demo/l2lab.ts and its hooks in sim.ts): a recording that runs on
// the simulated clock and ends at its caps, a folder with one recording in it, replays whose results
// are made from their settings (the same ones every time, and consistent with each other), and the
// refusals in the core's words (crates/kerf/src/api_l2.rs, l2rec.rs, l2lab.rs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk, TICK_MS } from "../src/demo/sim.ts";

const NOW = 1_795_800_000_000;

function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 40 });
  sim.attach(() => {});
  const get = (route) => sim.request("GET", route);
  const post = (route, body = {}) => sim.request("POST", route, body);
  const ok = (route, body = {}) => {
    const answer = route.startsWith("GET ") ? get(route.slice(4)) : post(route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const read = (route) => ok(`GET ${route}`);
  const refused = (route, body = {}) => {
    const answer = post(route, body);
    assert.equal(answer.body.ok, false, `${route} ${JSON.stringify(body)} should have been refused`);
    assert.equal(answer.status, 400);
    return answer.body.error;
  };
  /** the simulated clock moves on by `ms` */
  const wait = (ms) => {
    for (let i = 0; i < Math.ceil(ms / TICK_MS); i += 1) sim.tick();
  };
  /** a replay, asked until it is done */
  const finish = (id) => {
    for (let i = 0; i < 10; i += 1) {
      const job = read(`/api/l2/replay?id=${id}`);
      if (job.state !== "running") return job;
    }
    assert.fail("the replay never finished");
  };
  return { sim, get, post, ok, read, refused, wait, finish };
}

const NAME = (d) => d.read("/api/l2/recordings").recordings[0].name;

test("the folder starts with one whole recording and says what it may hold", () => {
  const d = desk();
  const folder = d.read("/api/l2/recordings");
  assert.equal(folder.recordings.length, 1);
  const rec = folder.recordings[0];
  assert.equal(rec.market, "BTC");
  assert.equal(rec.complete, true);
  assert.equal(rec.problem, null);
  assert.equal(rec.active, false);
  assert.equal(rec.duration_ms, 30 * 60_000);
  assert.match(rec.name, /^BTC-simulated-\d{8}-\d{6}\.kl2$/);
  assert.ok(rec.books > 10_000 && rec.trades > 4_000 && rec.bytes > 100_000);
  assert.equal(folder.max_minutes, 240);
  assert.equal(folder.default_minutes, 30);
  assert.equal(folder.folder_cap_bytes, 2 * 1024 ** 3);
  assert.equal(folder.max_recording_bytes, 256 * 1024 ** 2);
  assert.equal(folder.status.on, false);
  assert.match(folder.dir, /recordings$/);
  assert.equal(folder.folder_bytes, rec.bytes);
  assert.match(d.ok("/api/l2/open-folder").path, /recordings$/);
});

test("a recording runs on the simulated clock, counts what it keeps, and is listed while it is written", () => {
  const d = desk();
  d.ok("/api/select", { coin: "HYPE" });
  const started = d.ok("/api/l2/record/start", { minutes: 5 });
  assert.equal(started.on, true);
  assert.equal(started.coin, "HYPE", "the market on the chart");
  assert.equal(started.max_ms, 5 * 60_000);
  assert.match(started.file, /^HYPE-simulated-\d{8}-\d{6}\.kl2$/);
  d.wait(20_000);
  const live = d.read("/api/l2/status");
  assert.ok(live.elapsed_ms >= 19_000 && live.elapsed_ms <= 21_000, `${live.elapsed_ms}`);
  assert.ok(live.books > 100 && live.trades > 40 && live.bytes > 2_000 && live.frames >= 19, JSON.stringify(live));
  assert.equal(live.dropped, 0);
  // the file being written is in the list, not finished, and cannot be deleted
  const listed = d.read("/api/l2/recordings");
  assert.equal(listed.recordings.length, 2);
  const mine = listed.recordings.find((r) => r.name === started.file);
  assert.deepEqual([mine.active, mine.complete, mine.market], [true, false, "HYPE"]);
  assert.match(mine.problem, /not finished/);
  assert.equal(d.refused("/api/l2/recordings/delete", { name: started.file }), "this recording is still being written: stop it first");
  // a second one is refused while it runs
  assert.equal(d.refused("/api/l2/record/start", { minutes: 5 }), "a recording of HYPE is running: stop it first");
  // stopped: kept, whole, with what it holds
  const stopped = d.ok("/api/l2/record/stop");
  assert.equal(stopped.on, false);
  assert.equal(stopped.last, "ended: stopped");
  const after = d.read("/api/l2/recordings");
  const kept = after.recordings.find((r) => r.name === started.file);
  assert.deepEqual([kept.active, kept.complete, kept.problem], [false, true, null]);
  assert.ok(kept.books >= live.books && kept.duration_ms >= 19_000);
  // stopping what does not run is harmless
  assert.equal(d.ok("/api/l2/record/stop").on, false);
  // deleted by its name
  assert.equal(d.ok("/api/l2/recordings/delete", { name: started.file }).recordings.length, 1);
});

test("a recording ends by itself at its duration and its minutes are checked", () => {
  const d = desk();
  d.ok("/api/l2/record/start", { minutes: 1 });
  d.wait(30_000);
  assert.equal(d.read("/api/l2/status").on, true);
  d.wait(31_000);
  const done = d.read("/api/l2/status");
  assert.equal(done.on, false);
  assert.equal(done.last, "ended: duration cap");
  const rec = d.read("/api/l2/recordings").recordings.find((r) => r.market !== "BTC" || r.duration_ms < 61_000 && r.duration_ms > 0);
  assert.ok(rec.duration_ms <= 60_000 && rec.complete);
  for (const minutes of [0, 241, 1.5, -3]) assert.equal(d.refused("/api/l2/record/start", { minutes }), "a recording is 1 to 240 minutes", String(minutes));
  // a market given by name is recorded as named; the default is 30 minutes
  const started = d.ok("/api/l2/record/start", { coin: "ETH" });
  assert.equal(started.coin, "ETH");
  assert.equal(started.max_ms, 30 * 60_000);
});

test("only a name of the folder is deleted, and the refusals are the core's", () => {
  const d = desk();
  for (const bad of ["", "../x.kl2", "a/b.kl2", "a\\b.kl2", "C:x.kl2", ".x.kl2", "x.txt"]) assert.equal(d.refused("/api/l2/recordings/delete", { name: bad }), "that is not the name of a recording", bad);
  assert.equal(d.refused("/api/l2/recordings/delete", { name: "nothing.kl2" }), "there is no recording nothing.kl2");
  assert.equal(d.read("/api/l2/recordings").recordings.length, 1);
});

test("a replay is asked until it is done, and hands over the core's shapes", () => {
  const d = desk();
  const { id } = d.ok("/api/l2/replay/start", { name: NAME(d), params: { size_usd: 200 } });
  const first = d.read(`/api/l2/replay?id=${id}`);
  assert.equal(first.state, "running");
  assert.ok(first.progress > 0 && first.progress < 1);
  assert.deepEqual(first.results, [], "no results until it is done");
  const done = d.finish(id);
  assert.equal(done.state, "done");
  assert.equal(done.progress, 1);
  assert.equal(done.error, null);
  assert.deepEqual(done.latencies, [50]);
  assert.equal(done.results.length, 1);
  const { source, report } = done.results[0];
  assert.deepEqual([source.market, source.network, source.complete, source.problem], ["BTC", "simulated", true, null]);
  assert.equal(report.schema_version, 1);
  assert.equal(report.coin, "BTC");
  assert.equal(report.params.latency_ms, 50);
  assert.equal(report.params.size_usd, 200);
  assert.equal(report.params.cancel_model, "proportional");
  assert.ok(report.fills_total > 5 && report.fills.length === report.fills_total);
  assert.ok(report.curve.length >= 20 && report.curve.length <= 300);
});

test("the numbers of a result agree with each other the way the core's do", () => {
  const d = desk();
  const { id } = d.ok("/api/l2/replay/start", { name: NAME(d), params: { side: "both", size_usd: 150, latency_ms: 30 } });
  const { report: r } = d.finish(id).results[0];
  const sum = (rows, key) => rows.reduce((s, row) => s + row[key], 0);
  const close = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a), Math.abs(b)) + 1e-6, `${why}: ${a} against ${b}`);
  close(sum(r.fills, "usd"), r.pnl.volume_usd, "the volume is the table's");
  close(r.orders.filled_usd, r.pnl.volume_usd, "the filled size is the volume");
  close(r.pnl.buys + r.pnl.sells, r.fills_total, "buys and sells are the fills");
  close(r.curve[r.curve.length - 1][1], r.pnl.net_usd, "the curve ends at the net result");
  close(r.pnl.gross_usd - r.pnl.net_usd, r.fees.total_usd, "gross less net is the fees");
  close(sum(r.fills, "fee_usd"), r.fees.total_usd, "the fees are the table's");
  close(r.fees.maker_usd + r.fees.builder_usd, r.fees.total_usd, "maker and KERF's fee make the fees");
  close(sum(r.fills.map((f) => ({ q: f.side === "buy" ? f.sz : -f.sz })), "q"), r.pnl.position, "the position is the signed sum");
  assert.ok(r.pnl.max_drawdown_usd >= 0);
  assert.ok(r.orders.fill_rate_orders >= 0 && r.orders.fill_rate_orders <= 1);
  assert.ok(r.orders.fill_rate_size >= 0 && r.orders.fill_rate_size <= 1);
  assert.ok(r.fills.every((f, i) => i === 0 || f.t_ms >= r.fills[i - 1].t_ms), "the fills are in time order");
  assert.ok(r.fills.every((f) => f.t_ms >= r.from_ms && f.t_ms <= r.to_ms));
  assert.equal(r.queue.queue_fills + r.queue.through_fills + r.queue.book_through_fills, r.fills_total);
  // a markout the tape could not measure (too near its end) is empty, not zero
  const measured = r.fills.filter((f) => f.m5_bps !== null).length;
  assert.equal(r.markout_5s.measured, measured);
  assert.ok(r.markout_30s.measured <= r.markout_5s.measured);
  const weighted = r.fills.filter((f) => f.m5_bps !== null).reduce((s, f) => s + f.m5_bps * f.usd, 0) / r.fills.filter((f) => f.m5_bps !== null).reduce((s, f) => s + f.usd, 0);
  close(r.markout_5s.bps, weighted, "the markout is weighted by size");
  assert.equal(r.fees.tier, "standard");
  close(r.fees.builder_bps, 0.5, "the standard tier's builder fee");
});

test("the same recording and settings give the same bytes; other settings give other numbers that move the right way", () => {
  const d = desk();
  const name = NAME(d);
  const run = (params, compare = false) => d.finish(d.ok("/api/l2/replay/start", { name, params, compare_latency: compare }).id).results;
  const base = { side: "buy", size_usd: 100, offset_ticks: 0, anti_snipe: true, latency_ms: 50 };
  assert.equal(JSON.stringify(run(base)), JSON.stringify(run(base)));
  // a desk of another seed, the same recording name: still the same
  const other = desk(99);
  const second = other.finish(other.ok("/api/l2/replay/start", { name, params: base }).id).results;
  assert.equal(JSON.stringify(run(base)[0].report.fills), JSON.stringify(second[0].report.fills));
  const fills = (params) => run(params)[0].report.fills_total;
  assert.ok(fills({ ...base, latency_ms: 0 }) > fills({ ...base, latency_ms: 400 }), "a slower latency fills less");
  assert.ok(fills({ ...base, side: "both" }) > fills(base), "two sides fill more");
  assert.ok(fills({ ...base, offset_ticks: 3 }) < fills(base), "an order deeper in the book fills less");
  assert.ok(fills({ ...base, cancel_model: "optimistic" }) >= fills({ ...base, cancel_model: "pessimistic" }), "the optimistic queue model never fills less than the pessimistic one");
  const join = run({ ...base, strategy: "join" })[0].report;
  assert.equal(join.orders.shield_retreats, 0);
  assert.equal(run({ ...base, anti_snipe: false })[0].report.orders.shield_retreats, 0);
  // KERF's fee by tier: 0.5, 0.2, 0.1 bps, and none with the referral from Pro up
  const builder = (tier, referral) => run({ ...base, tier, referral })[0].report.fees.builder_bps;
  assert.deepEqual([builder("standard", false), builder("pro", false), builder("desk", false), builder("pro", true), builder("desk", true), builder("standard", true)], [0.5, 0.2, 0.1, 0, 0, 0.5]);
});

test("compare latency is three runs of the same tape at 0, 50 and 200 ms", () => {
  const d = desk();
  const results = d.finish(d.ok("/api/l2/replay/start", { name: NAME(d), compare_latency: true, params: { side: "both", size_usd: 120 } }).id);
  assert.deepEqual(results.latencies, [0, 50, 200]);
  assert.deepEqual(results.results.map((r) => r.report.params.latency_ms), [0, 50, 200]);
  assert.ok(results.results.every((r) => r.report.tape.books === results.results[0].report.tape.books), "the same tape in each");
  const fills = results.results.map((r) => r.report.fills_total);
  assert.ok(fills[0] >= fills[1] && fills[1] >= fills[2], `fills fall as the latency grows: ${fills}`);
});

test("a replay is refused in the core's words, and cancelled while it runs", () => {
  const d = desk();
  const name = NAME(d);
  assert.equal(d.refused("/api/l2/replay/start", { name: "nothing.kl2" }), "there is no recording nothing.kl2");
  assert.equal(d.refused("/api/l2/replay/start", { name: "../a.kl2" }), "that is not the name of a recording");
  assert.equal(d.refused("/api/l2/replay/start", { name, params: { size_usd: 5 } }), "the size is $10 to $1,000,000");
  assert.equal(d.refused("/api/l2/replay/start", { name, params: { offset_ticks: 99 } }), "the offset is -5 to 20 ticks");
  assert.equal(d.refused("/api/l2/replay/start", { name, params: { latency_ms: 99_999 } }), "the latency is 0 to 5000 ms");
  assert.match(d.refused("/api/l2/replay/start", { name, params: { strategy: "magic" } }), /^not a replay request/);
  const unknown = d.get("/api/l2/replay?id=999");
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.error, "there is no replay 999");
  assert.equal(d.refused("/api/l2/replay/cancel", { id: 999 }), "there is no replay 999");
  // cancelled before it is done: no results
  const { id } = d.ok("/api/l2/replay/start", { name });
  const view = d.ok("/api/l2/replay/cancel", { id });
  assert.equal(view.state, "cancelled");
  assert.equal(d.read(`/api/l2/replay?id=${id}`).state, "cancelled");
  assert.deepEqual(d.read(`/api/l2/replay?id=${id}`).results, []);
  // only two run at once
  d.ok("/api/l2/replay/start", { name });
  d.ok("/api/l2/replay/start", { name });
  assert.equal(d.refused("/api/l2/replay/start", { name }), "2 replays are running: wait for one to finish, or cancel it");
});
