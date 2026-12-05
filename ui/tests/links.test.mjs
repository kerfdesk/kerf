// Panel linking: the chip of each panel, the market it shows, what choosing a market does, what is stored
// and what the other windows of the desk say. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CHOICE, EMPTY_LINKS, applyMessage, channelName, choiceOf, choose, chipTitle, formatLinks, marketOf, parseLinks, readMessage, withChoice } from "../src/links.ts";

test("by default every panel behaves as the desk always did: Blue panels follow the selected market, the extra charts keep their own", () => {
  assert.deepEqual(DEFAULT_CHOICE, { chart0: "blue", chart1: "none", chart2: "none", chart3: "none", book: "blue", entry: "blue", pop: "blue" });
  for (const panel of ["chart0", "book", "entry", "pop"]) assert.equal(marketOf(EMPTY_LINKS, panel, "BTC"), "BTC", panel);
  for (const panel of ["chart1", "chart2", "chart3"]) assert.equal(marketOf(EMPTY_LINKS, panel, "BTC"), null, `${panel} keeps the choice of market it always had`);
  assert.equal(formatLinks(EMPTY_LINKS), "", "nothing is stored for a page nobody touched");
});

test("choosing a market in a Blue panel is the desk's selection; in a colour it moves that colour; with no colour it moves that panel only", () => {
  const blue = choose(EMPTY_LINKS, "book", "ETH");
  assert.deepEqual([blue.to, blue.coin], ["desk", "ETH"]);
  assert.equal(blue.state, EMPTY_LINKS, "the desk keeps Blue's market: nothing is stored here");
  let state = withChoice(EMPTY_LINKS, "chart1", "lime", "SOL");
  state = withChoice(state, "chart2", "lime", "HYPE");
  assert.equal(state.markets.lime, "SOL", "the first panel into a colour gives it the market it showed");
  assert.equal(marketOf(state, "chart2", "BTC"), "SOL", "the second one moves to the colour's market");
  const moved = choose(state, "chart2", "DOGE");
  assert.deepEqual([moved.to, moved.color, moved.coin], ["group", "lime", "DOGE"]);
  assert.equal(marketOf(moved.state, "chart1", "BTC"), "DOGE", "every panel of the colour follows");
  assert.equal(marketOf(moved.state, "book", "BTC"), "BTC", "a Blue panel does not");
  const own = choose(withChoice(moved.state, "entry", "none", "BTC"), "entry", "ARB");
  assert.deepEqual([own.to, own.coin], ["own", "ARB"]);
  assert.equal(marketOf(own.state, "entry", "BTC"), "ARB");
  assert.equal(marketOf(own.state, "chart1", "BTC"), "DOGE");
  // a chart after the first keeps its market in the dock's own settings: a chip of none leaves it there
  const cell = choose(withChoice(EMPTY_LINKS, "chart2", "none", "SOL"), "chart2", "OP");
  assert.deepEqual([cell.to, cell.coin], ["own", "OP"]);
  assert.deepEqual(cell.state.own, {}, "nothing of it is kept here");
  assert.equal(marketOf(cell.state, "chart2", "BTC"), null);
});

test("a colour that holds no market yet shows the selection; leaving for none keeps the market the panel had", () => {
  const state = withChoice(EMPTY_LINKS, "book", "amber", "");
  assert.equal(choiceOf(state, "book"), "amber");
  assert.equal(marketOf(state, "book", "BTC"), "BTC", "no market was given: the selected one");
  const left = withChoice(withChoice(EMPTY_LINKS, "chart0", "violet", "ETH"), "chart0", "none", "ETH");
  assert.equal(marketOf(left, "chart0", "BTC"), "ETH", "kept");
  assert.equal(left.markets.violet, "ETH", "the colour keeps its market for the others");
});

test("what is stored is only what differs from the default, and what is read back is checked", () => {
  const state = choose(withChoice(withChoice(EMPTY_LINKS, "chart1", "lime", "SOL"), "book", "blue", "BTC"), "chart1", "DOGE").state;
  const text = formatLinks(state);
  assert.deepEqual(JSON.parse(text), { choices: { chart1: "lime" }, markets: { lime: "DOGE" } });
  assert.deepEqual(parseLinks(text), { choices: { chart1: "lime" }, markets: { lime: "DOGE" }, own: {} });
  assert.deepEqual(parseLinks(""), EMPTY_LINKS);
  assert.deepEqual(parseLinks("not json"), EMPTY_LINKS);
  assert.deepEqual(parseLinks("[1]"), EMPTY_LINKS);
  const odd = parseLinks(JSON.stringify({ choices: { chart1: "green", book: "lime", nope: "blue" }, markets: { blue: "BTC", lime: "", amber: "x".repeat(41), violet: "ETH" }, own: { entry: "SOL", pop: 3 } }));
  assert.deepEqual(odd, { choices: { book: "lime" }, markets: { violet: "ETH" }, own: { entry: "SOL" } });
});

test("windows of one desk talk on a channel named after its port; a message that is not ours is nothing", () => {
  assert.equal(channelName("8787"), "kerf-links-8787");
  assert.notEqual(channelName("8787"), channelName("8899"), "two desks on one machine do not mix");
  assert.equal(channelName(""), "kerf-links-default");
  assert.deepEqual(readMessage({ kind: "market", color: "lime", coin: "SOL" }), { kind: "market", color: "lime", coin: "SOL" });
  assert.equal(readMessage({ kind: "market", color: "blue", coin: "SOL" }), null, "Blue is the desk's selection: it is not sent");
  assert.equal(readMessage({ kind: "market", color: "lime", coin: "" }), null);
  assert.deepEqual(readMessage({ kind: "hello" }), { kind: "hello" });
  assert.deepEqual(readMessage({ kind: "markets", markets: { lime: "SOL", blue: "BTC" } }), { kind: "markets", markets: { lime: "SOL" } });
  assert.equal(readMessage("hi"), null);
  assert.equal(readMessage({ kind: "other" }), null);
  const heard = applyMessage(EMPTY_LINKS, { kind: "market", color: "amber", coin: "ARB" });
  assert.equal(marketOf(withChoice(heard, "chart1", "amber", "x"), "chart1", "BTC"), "ARB");
  assert.equal(applyMessage(heard, { kind: "hello" }), heard);
  assert.equal(applyMessage(heard, { kind: "markets", markets: { violet: "OP" } }).markets.violet, "OP");
});

test("the chip's tooltip says what the panel follows", () => {
  assert.match(chipTitle("book", "blue", "BTC"), /^Order book: Blue, it follows the market selected in the list and on the desk \(BTC\)/);
  assert.match(chipTitle("chart2", "lime", "SOL"), /^Chart 3: Lime, it follows every Lime panel \(SOL\)/);
  assert.match(chipTitle("chart1", "none", "ETH"), /^Chart 2: no link, it keeps its own market \(ETH\)/);
});
