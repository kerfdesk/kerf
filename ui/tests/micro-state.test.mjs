// How the page takes `state.micro` from the core's stream: the readouts follow the selected market, the
// page's own list of absorptions grows with each push that brings a new one (the core keeps only the
// newest sixteen), starts over for another market, and an older core that sends no signals leaves the
// readouts at "—". Run on the simulated core's own messages, without a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";
import { ABSORPTION_LOG_KEEP, EMPTY_LOG, absorptionAtPrice, mergeAbsorptions, obiBar, vpinGauge } from "../src/microflow.ts";

const NOW = 1_795_800_000_000;

function stream(seed = 42) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 200 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const states = () => messages.filter((message) => message.t === "state");
  return { sim, messages, states };
}

/** what the store does with each state message of one market */
function fold(states, log = EMPTY_LOG) {
  let held = log;
  for (const state of states) held = mergeAbsorptions(held, state.micro);
  return held;
}

test("every state of the stream carries the selected market's signals, in the shape the page reads", () => {
  const { sim, states } = stream();
  for (let i = 0; i < 400; i += 1) sim.tick();
  const list = states();
  assert.ok(list.length > 100);
  for (const state of list) {
    assert.ok(state.micro, "signals on every push after the first book");
    assert.equal(state.micro.coin, state.selected.coin);
    assert.ok(state.micro.obi === null || (state.micro.obi >= -1 && state.micro.obi <= 1));
    assert.ok(state.micro.vpin === null || (state.micro.vpin >= 0 && state.micro.vpin <= 1));
    // what the readouts make of them is always something they can draw
    const bar = obiBar(state.micro.obi);
    assert.ok(bar.left >= 0 && bar.left + bar.width <= 100.0001);
    const gauge = vpinGauge(state.micro);
    assert.ok(gauge.fill >= 0 && gauge.fill <= 100);
    assert.match(gauge.buckets, /^\d+\/10$/);
  }
});

test("the page's list grows with the pushes: more than the core's sixteen, each event once, oldest first", () => {
  const { sim, states } = stream();
  for (let i = 0; i < 9_600; i += 1) sim.tick();
  const log = fold(states());
  const seen = new Set();
  for (const state of states()) for (const event of state.micro.absorptions) seen.add(`${event.side}|${event.at_ms}|${event.px}`);
  assert.ok(seen.size > 16, `the sandbox had ${seen.size} absorptions in 20 minutes`);
  assert.equal(log.coin, states()[0].selected.coin);
  assert.equal(log.list.length, Math.min(seen.size, ABSORPTION_LOG_KEEP), "each event once");
  for (let i = 1; i < log.list.length; i += 1) assert.ok(log.list[i - 1].at_ms <= log.list[i].at_ms);
  // the core's newest sixteen are the tail of the page's list
  const last = states().at(-1).micro.absorptions;
  assert.deepEqual(log.list.slice(-last.length), [...last].reverse());
});

test("the stream of pushes does not make a new list unless an absorption is new", () => {
  const { sim, states } = stream();
  for (let i = 0; i < 2_400; i += 1) sim.tick();
  let held = EMPTY_LOG;
  let changes = 0;
  for (const state of states()) {
    const next = mergeAbsorptions(held, state.micro);
    if (next !== held) changes += 1;
    held = next;
  }
  assert.ok(changes > 0 && changes < states().length / 3, `${changes} changes in ${states().length} pushes`);
});

test("selecting another market starts the list over; the first push of it may have no signals yet and changes nothing", () => {
  const { sim, states } = stream();
  for (let i = 0; i < 4_800; i += 1) sim.tick();
  const hype = fold(states());
  assert.equal(hype.coin, "HYPE");
  const before = states().length;
  sim.request("POST", "/api/select", { coin: "ETH" });
  for (let i = 0; i < 1_200; i += 1) sim.tick();
  const after = states().slice(before);
  // a push without signals (the core has none for a market before its first book) leaves the list alone
  assert.equal(mergeAbsorptions(hype, null), hype);
  const eth = fold(after, hype);
  assert.equal(eth.coin, "ETH");
  assert.ok(eth.list.every((event) => event.px > 1_000 && event.px < 3_000), "only ETH's prices");
});

test("a row of the DOM carries a badge for an absorption of the last minute at its price, and not once it is older", () => {
  const { sim, states } = stream();
  for (let i = 0; i < 4_800; i += 1) sim.tick();
  const log = fold(states());
  const newest = log.list.at(-1);
  assert.ok(newest, "the sandbox absorbed something in the first ten minutes");
  const now = newest.at_ms + 20_000;
  const badge = absorptionAtPrice(log.list, newest.px, 0.001, now, (px) => px.toFixed(3));
  assert.ok(badge, "20 s after");
  assert.equal(badge.side, newest.side);
  assert.equal(absorptionAtPrice(log.list.filter((event) => event.px === newest.px), newest.px, 0.001, newest.at_ms + 61_000, String), null, "a minute later it has gone");
});

test("an older core sends no signals at all: the readouts say so with dashes and the list stays as it was", () => {
  const bar = obiBar(undefined);
  assert.equal(bar.text, "—");
  assert.equal(vpinGauge(undefined).text, "—");
  assert.equal(mergeAbsorptions(EMPTY_LOG, undefined), EMPTY_LOG);
  // a state of a core before this feature, as the store takes it
  const state = { selected: { coin: "BTC" } };
  assert.equal(mergeAbsorptions(EMPTY_LOG, state.micro), EMPTY_LOG);
});
