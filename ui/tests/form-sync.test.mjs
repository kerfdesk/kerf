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
  return [make(), make()];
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

test("the desk page does not take a form from a pop-out, a pop-out does not answer a request", () => {
  const [deskEnd, popEnd] = pair();
  const desk = store(FORM);
  const pop = store({ ...FORM, usd: "9" });
  startFormSync({ role: "desk", channel: deskEnd, get: desk.get, apply: () => assert.fail("the desk page applied a form"), subscribe: desk.subscribe });
  startFormSync({ role: "popout", channel: popEnd, get: pop.get, apply: pop.set, subscribe: pop.subscribe });
  popEnd.postMessage({ t: "kerf-form", form: { usd: "777" } });
  assert.equal(desk.get().usd, "1000");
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
