// The whole form of a tab through a reload of it (v1.3.1): what is taken back is a whole form of today, prices only on their own market, and nothing of
// it on another desk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { formLike, stopChecks } from "../src/formLike.ts";

const store = new Map();
globalThis.sessionStorage = new Proxy(
  { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) },
  { ownKeys: () => [...store.keys()], getOwnPropertyDescriptor: (_, k) => (store.has(k) ? { configurable: true, enumerable: true, value: store.get(k) } : undefined) },
);
let load = "reload";
performance.getEntriesByType = () => [{ type: load }];
/** Another load of the page: a module of its own. */
let loads = 0;
const page = (type) => ((load = type), import(`../src/kept.ts?load=${(loads += 1)}`));

const FIRST = { side: true, stop: { on: false, mode: "pct", stop: "2", tp: "" }, reduceOnly: false };
const valid = formLike(FIRST, stopChecks("stop"));
/** A form of a page on a market. */
function form(kept, { market = "BTC", settled } = {}) {
  const heard = [];
  const one = {
    now: structuredClone(FIRST),
    market,
    set(patch) {
      one.now = { ...one.now, ...patch };
      heard.forEach((hear) => hear());
    },
  };
  one.back = kept.keepForm("t", {
    get: () => one.now,
    put: one.set,
    subscribe: (hear) => heard.push(hear),
    valid,
    market: () => one.market,
    elsewhere: (f) => ({ ...f, stop: f.stop.mode === "px" ? { ...f.stop, stop: "" } : f.stop }),
    first: () => FIRST,
    settled,
  });
  return one;
}
const SET = { side: false, stop: { on: true, mode: "px", stop: "59000", tp: "" }, reduceOnly: true };

test("a form is there after a reload, its price once the market is known to be the same one", async () => {
  store.clear();
  form(await page("navigate")).set(SET);
  const back = form(await page("reload"), { market: "" });
  assert.equal(back.back, true);
  assert.deepEqual(back.now, { ...SET, stop: { ...SET.stop, stop: "" } }, "until the market is known the stop has no price: the button waits");
  back.market = "BTC";
  back.set({});
  assert.deepEqual(back.now, SET);
  // and it is kept for the next reload
  const again = form(await page("reload"));
  again.set({});
  assert.deepEqual(again.now, SET);
});

test("on another market the price stays away, and what a person has changed meanwhile stands", async () => {
  store.clear();
  form(await page("navigate")).set(SET);
  const other = form(await page("reload"), { market: "" });
  other.market = "ETH";
  other.set({});
  assert.equal(other.now.stop.stop, "");
  assert.equal(other.now.reduceOnly, true);
  store.clear();
  form(await page("navigate")).set(SET);
  const typed = form(await page("reload"), { market: "" });
  typed.set({ stop: { on: true, mode: "px", stop: "58000", tp: "" } });
  typed.market = "BTC";
  typed.set({});
  assert.equal(typed.now.stop.stop, "58000");
});

test("a page opened another way starts anew; so does one that comes back on another desk, and nothing older returns with the next reload", async () => {
  store.clear();
  form(await page("navigate")).set(SET);
  assert.equal(form(await page("navigate")).back, false);
  assert.equal(form(await page("reload")).back, false, "nor is it there for the reload of that page");
  form(await page("navigate")).set(SET);
  const kept = await page("reload");
  const one = form(kept, { market: "" });
  kept.allAnew();
  one.market = "BTC";
  one.set({});
  assert.deepEqual(one.now, FIRST);
  const next = form(await page("reload"));
  next.set({});
  assert.deepEqual(next.now, FIRST);
});

test("the factory's form is not kept before the person's own defaults have come", async () => {
  store.clear();
  let settled = false;
  const one = form(await page("navigate"), { settled: () => settled });
  one.set({});
  assert.equal(store.size, 0);
  settled = true;
  one.set({ reduceOnly: true });
  assert.equal(form(await page("reload")).back, true);
});

test("what is not a whole form of today is not taken", () => {
  assert.equal(valid(SET), true);
  assert.equal(valid({ ...SET, stop: { ...SET.stop, tpMode: "ladder", ladder: [{ distance: "1", share: "50" }] } }), true);
  for (const bad of [null, [], "x", { side: true }, { ...SET, more: 1 }, { ...SET, side: "Sell" }, { ...SET, stop: { ...SET.stop, mode: "usd" } }, { ...SET, stop: { ...SET.stop, ladder: [{ distance: 1 }] } }, { ...SET, stop: { ...SET.stop, stop: "9".repeat(50) } }])
    assert.equal(valid(bad), false, JSON.stringify(bad));
});
