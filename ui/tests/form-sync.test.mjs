import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeKnown, startFormSync } from "../src/formSync.ts";

/** Two ends of one channel: what one posts, the other hears at once. */
function pair() {
  const ends = [];
  const make = () => {
    const end = {
      onmessage: null,
      closed: false,
      posted: [],
      postMessage(message) {
        end.posted.push(message);
        for (const other of ends) if (other !== end && !other.closed) other.onmessage?.({ data: structuredClone(message) });
      },
      close() {
        end.closed = true;
      },
    };
    ends.push(end);
    return end;
  };
  return [make(), make(), make];
}

/** A store of one form: `set` replaces it and tells the listeners. */
function store(initial) {
  let form = initial;
  const listeners = new Set();
  return {
    get: () => form,
    set(next) {
      form = next;
      listeners.forEach((listener) => listener());
    },
    notify: () => listeners.forEach((listener) => listener()),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listeners,
  };
}

const FORM = { sizing: "usd", usd: "1000", coins: "", offset: 0, reduceOnly: false, stopDraft: { on: false, mode: "pct", stop: "2", tp: "" } };

test("a pop-out takes the desk page's form: the same fields, a nested one too", () => {
  const [deskEnd, popEnd] = pair();
  const desk = store({ ...FORM, usd: "250", offset: 3, reduceOnly: true, stopDraft: { on: true, mode: "px", stop: "99.5", tp: "105" } });
  const pop = store(FORM);
  const a = startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: () => {}, subscribe: desk.subscribe });
  let heard = 0;
  const b = startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe, onForm: () => (heard += 1) });
  assert.equal(b.ready(), true, "the desk answered the request at once");
  assert.equal(heard, 1);
  assert.deepEqual(pop.get(), desk.get());
  a.stop();
  b.stop();
});

test("a pop-out is not ready until the desk page has sent its form", () => {
  const [, popEnd] = pair();
  const pop = store(FORM);
  const sync = startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  assert.equal(sync.ready(), false);
  assert.deepEqual(popEnd.posted, [{ t: "kerf-form?" }], "it asked");
  assert.deepEqual(pop.get(), FORM, "nothing arrived: its own default form is untouched");
  sync.stop();
});

test("every change of the desk page's form goes out; the unchanged form does not", () => {
  const [deskEnd, popEnd] = pair();
  const desk = store(FORM);
  const pop = store(FORM);
  startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: () => {}, subscribe: desk.subscribe });
  startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  const sent = () => deskEnd.posted.filter((message) => message.t === "kerf-form").length;
  const before = sent();
  desk.notify();
  desk.notify();
  assert.equal(sent(), before, "the store tells of every frame: the same form is not sent again");
  desk.set({ ...FORM, usd: "75" });
  assert.equal(sent(), before + 1);
  assert.equal(pop.get().usd, "75");
  desk.set({ ...desk.get(), reduceOnly: true });
  assert.equal(pop.get().reduceOnly, true);
});

test("a form is merged by kind: another kind, an unknown field and a huge text are left out", () => {
  assert.deepEqual(mergeKnown(FORM, { usd: 5, offset: "3", coins: "x".repeat(201), future: "x", reduceOnly: true }), { ...FORM, reduceOnly: true });
  assert.deepEqual(mergeKnown(FORM, { stopDraft: { on: true, mode: 7, stop: "9", extra: 1 } }), { ...FORM, stopDraft: { on: true, mode: "pct", stop: "9", tp: "" } });
  assert.deepEqual(mergeKnown(FORM, { usd: null, offset: NaN }), FORM);
  assert.equal(mergeKnown(FORM, null), FORM);
  assert.equal(mergeKnown(FORM, "text"), FORM);
  assert.equal(mergeKnown(FORM, [1, 2]), FORM);
});

test("what arrives is merged into the pop-out's own form, not swapped in", () => {
  const [deskEnd, popEnd] = pair();
  const pop = store(FORM);
  startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  deskEnd.postMessage({ t: "kerf-form", form: { usd: "40", somethingNew: 1 } });
  assert.deepEqual(pop.get(), { ...FORM, usd: "40" });
  // a message that is no form, or from nobody's protocol, changes nothing
  deskEnd.postMessage({ t: "other" });
  deskEnd.postMessage("text");
  deskEnd.postMessage(null);
  assert.equal(pop.get().usd, "40");
});

// v1.3.1 (LEDGER 73): the order panel in a window of its own. The size typed there stayed in the window, and a hotkey pressed on the desk
// page sent the size of the page's hidden form.
test("what is typed in a window reaches the desk page and its other windows: the desk has one form", () => {
  const [deskEnd, popEnd, more] = pair();
  const otherEnd = more();
  const desk = store({ ...FORM, usd: "1000" });
  const pop = store(FORM);
  const other = store(FORM);
  startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: desk.set, subscribe: desk.subscribe });
  const applied = [];
  startFormSync({ role: "popout", id: "ticket", channel: popEnd, get: pop.get, apply: (form) => (applied.push(form.usd), pop.set(form)), subscribe: pop.subscribe });
  startFormSync({ role: "popout", id: "chart", channel: otherEnd, get: other.get, apply: other.set, subscribe: other.subscribe });
  assert.equal(pop.get().usd, "1000");
  const before = applied.length;
  // the person types 2, 25, 250 in the window's ticket
  for (const usd of ["2", "25", "250"]) pop.set({ ...pop.get(), usd });
  assert.equal(desk.get().usd, "250", "the desk page's own form, which its hotkeys read");
  assert.equal(other.get().usd, "250", "and the form of the desk's other window");
  assert.equal(pop.get().usd, "250");
  assert.equal(applied.length, before, "the window that typed is not answered with its own words");
  const typed = popEnd.posted.filter((message) => message.t === "kerf-form!");
  assert.equal(typed.length, 3);
  assert.equal(typed[2].by, "ticket");
  assert.equal(deskEnd.posted.filter((message) => message.t === "kerf-form" && message.by === "ticket").length, 3, "one answer for each, with the window's name on it");
  // a nested field too (the stop of the form)
  pop.set({ ...pop.get(), stopDraft: { ...pop.get().stopDraft, on: true, stop: "3" } });
  assert.deepEqual(desk.get().stopDraft, { on: true, mode: "pct", stop: "3", tp: "" });
  // the desk page changes the form (a price picked in the book, Setup): every window takes it, and nobody sends it back
  const sentBefore = popEnd.posted.length + otherEnd.posted.length;
  desk.set({ ...desk.get(), usd: "75" });
  assert.equal(pop.get().usd, "75");
  assert.equal(other.get().usd, "75");
  assert.equal(popEnd.posted.length + otherEnd.posted.length, sentBefore, "a form that arrived is not typed: it does not travel back");
  // frames that change nothing send nothing
  pop.notify();
  other.notify();
  desk.notify();
  assert.equal(popEnd.posted.length + otherEnd.posted.length, sentBefore);
});

test("a window that has not heard the desk page yet sends it nothing: its default form is nobody's", () => {
  const [deskEnd, popEnd] = pair();
  const pop = store(FORM);
  startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  pop.set({ ...FORM, usd: "5" });
  assert.deepEqual(popEnd.posted.map((message) => message.t), ["kerf-form?"]);
  // the desk page arrives: the window takes its form, and what the window had is gone, as before
  const desk = store({ ...FORM, usd: "400" });
  startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: desk.set, subscribe: desk.subscribe });
  deskEnd.onmessage({ data: { t: "kerf-form?" } });
  assert.equal(pop.get().usd, "400");
  assert.equal(desk.get().usd, "400");
});

test("the desk page takes a window's form by kind, and nothing but a form; a pop-out does not answer a request", () => {
  const [deskEnd, popEnd] = pair();
  const desk = store(FORM);
  const pop = store({ ...FORM, usd: "9" });
  startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: desk.set, subscribe: desk.subscribe });
  startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  // a page's own message from a window is not a window's form
  popEnd.postMessage({ t: "kerf-form", form: { usd: "777" } });
  assert.equal(desk.get().usd, "1000");
  // a window's form is merged like any: another kind, an unknown field and a huge text are left out
  popEnd.postMessage({ t: "kerf-form!", form: { usd: 5, offset: "3", coins: "x".repeat(201), future: "x" }, by: "w" });
  assert.deepEqual(desk.get(), FORM);
  popEnd.postMessage({ t: "kerf-form!", form: null, by: "w" });
  assert.deepEqual(desk.get(), FORM);
  const [otherDesk, otherPop] = pair();
  const second = store(FORM);
  startFormSync({ role: "popout", channel: otherPop, get: second.get, apply: second.set, subscribe: second.subscribe });
  otherDesk.postMessage({ t: "kerf-form?" });
  assert.deepEqual(otherPop.posted.filter((message) => message.t === "kerf-form"), []);
});

test("stopping lets go of the store and the channel; with no channel nothing is ever ready", () => {
  const [deskEnd] = pair();
  const desk = store(FORM);
  const sync = startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: () => {}, subscribe: desk.subscribe });
  assert.equal(desk.listeners.size, 1);
  sync.stop();
  assert.equal(desk.listeners.size, 0);
  assert.equal(deskEnd.closed, true);
  const none = startFormSync({ role: "popout", channel: null, get: desk.get, apply: () => {}, subscribe: desk.subscribe });
  assert.equal(none.ready(), false);
  none.stop();
});

// The design's look at LEDGER 73. A window's ticket on another market (its own link colour): ten coins at 1,667.3 typed there became the form
// of the desk page on BTC, whose key would have sent ten BTC.
test("a window whose ticket stands on another market: no form passes between the two, and they agree again on one market", () => {
  const [deskEnd, popEnd] = pair();
  const desk = store({ ...FORM, usd: "1000", coins: "0.1", offset: 2 });
  const pop = store({ ...FORM, usd: "9", coins: "" });
  let deskMarket = "BTC";
  let popMarket = "ETH";
  startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: desk.set, subscribe: desk.subscribe, market: () => deskMarket });
  const heard = [];
  const sync = startFormSync({ role: "popout", id: "w", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe, market: () => popMarket, onForm: (market) => heard.push(market), elsewhere: (form, own) => ({ ...form, coins: own.coins }) });
  assert.equal(sync.ready(), true);
  assert.deepEqual(heard, ["BTC"]);
  assert.deepEqual([pop.get().usd, pop.get().offset, pop.get().coins], ["1000", 2, ""], "the first form gives its settings, not the coins of the other market");
  pop.set({ ...pop.get(), coins: "10" });
  assert.equal(desk.get().coins, "0.1", "ten ETH are not ten BTC");
  desk.set({ ...desk.get(), usd: "55", coins: "0.2" });
  assert.deepEqual([pop.get().usd, pop.get().coins], ["1000", "10"], "nor the other way");
  // the window's ticket comes to the page's market: what it holds is not sent, the page's form is taken
  popMarket = "BTC";
  pop.set({ ...pop.get(), stopDraft: { ...pop.get().stopDraft, stop: "" } });
  assert.deepEqual([pop.get().usd, pop.get().coins], ["55", "0.2"]);
  assert.deepEqual([desk.get().usd, desk.get().coins], ["55", "0.2"]);
  pop.set({ ...pop.get(), usd: "60" });
  assert.equal(desk.get().usd, "60", "and from here they have one form");
});

test("the page and a window changed at one moment end with one form, and a late answer does not put back a text typed over", () => {
  // messages wait until they are let through
  const queue = [];
  const end = (to) => ({ onmessage: null, posted: [], postMessage(message) { const data = structuredClone(message); this.posted.push(data); queue.push(() => to().onmessage?.({ data })); }, close() {} });
  const ends = {};
  ends.desk = end(() => ends.pop);
  ends.pop = end(() => ends.desk);
  const run = (n = Infinity) => { while (queue.length > 0 && n-- > 0) queue.shift()(); };
  const desk = store(FORM);
  const pop = store(FORM);
  startFormSync({ role: "desk", channel: ends.desk, get: desk.get, apply: desk.set, subscribe: desk.subscribe });
  startFormSync({ role: "popout", id: "w", channel: ends.pop, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  run();
  desk.set({ ...desk.get(), usd: "100" });
  pop.set({ ...pop.get(), usd: "2000" });
  run();
  assert.equal(pop.get().usd, desk.get().usd, "one form");
  // the window types 2, 25, 250; the answer to the first comes when the third is typed
  pop.set({ ...pop.get(), usd: "2" });
  run(1);
  pop.set({ ...pop.get(), usd: "25" });
  pop.set({ ...pop.get(), usd: "250" });
  run(1);
  assert.equal(pop.get().usd, "250", "the answer to the 2 is passed over");
  run();
  assert.deepEqual([pop.get().usd, desk.get().usd], ["250", "250"]);
});

test("a chart's window has no ticket: what it writes is for the market the page last named, and a page that has moved on does not take it", () => {
  const queue = [];
  const ends = {};
  const end = (to) => ({ onmessage: null, postMessage(message) { const data = structuredClone(message); queue.push(() => ends[to].onmessage?.({ data })); }, close() {} });
  ends.desk = end("pop");
  ends.pop = end("desk");
  const run = () => { while (queue.length > 0) queue.shift()(); };
  const desk = store({ ...FORM, entryPx: "" });
  const pop = store({ ...FORM, entryPx: "" });
  let deskMarket = "ETH";
  startFormSync({ role: "desk", channel: ends.desk, get: desk.get, apply: desk.set, subscribe: desk.subscribe, market: () => deskMarket });
  startFormSync({ role: "popout", id: "chart", channel: ends.pop, get: pop.get, apply: pop.set, subscribe: pop.subscribe, market: () => "" });
  run();
  pop.set({ ...pop.get(), entryPx: "1667.3" });
  run();
  assert.equal(desk.get().entryPx, "1667.3", "the same market: the price picked on the window's chart is in the page's form");
  // the page goes to BTC while the window's next price is on its way
  pop.set({ ...pop.get(), entryPx: "1670" });
  deskMarket = "BTC";
  desk.set({ ...desk.get(), entryPx: "" });
  run();
  assert.equal(desk.get().entryPx, "", "a price of ETH is not a price of BTC");
  assert.equal(pop.get().entryPx, "", "and the window takes the page's form");
});
