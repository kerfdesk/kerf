// v1.3.1 (LEDGER 99): the size a tab was trading with is kept through a reload of that tab, and through nothing else (src/formKept.ts).
// Before, a reload made a new page whose form started with the defaults: $100 typed, F5, and the next order was $1,000.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FORM_KEPT_KEY, readKept, sizeOf, startKeptSize } from "../src/formKept.ts";

const FORM = { sizing: "usd", usd: "1000", coins: "", risk: "100", riskPct: "0.5", entryPx: "64.1", stop: "63", reduceOnly: true };

function storage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
  };
}

function store(initial) {
  let form = initial;
  const listeners = new Set();
  return {
    get: () => form,
    set(patch) {
      form = { ...form, ...patch };
      listeners.forEach((listener) => listener());
    },
    notify: () => listeners.forEach((listener) => listener()),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

test("a reload of the tab gives the size back; the prices and the switches of the form are not kept", () => {
  const tab = storage();
  // the first load: nothing kept, the defaults stand
  const first = store(FORM);
  assert.equal(startKeptSize({ storage: tab, reloaded: false, get: first.get, subscribe: first.subscribe, market: () => "HYPE", putCoins: (coins) => first.set({ coins }) }), null);
  assert.equal(tab.items.has(FORM_KEPT_KEY), false, "nothing is written until the form changes");
  // the person types $100, then switches to Risk $ 25
  first.set({ usd: "100" });
  assert.deepEqual(JSON.parse(tab.items.get(FORM_KEPT_KEY)), { sizing: "usd", usd: "100", coins: "", risk: "100", riskPct: "0.5", market: "HYPE" });
  first.set({ sizing: "risk", risk: "25", stop: "62.5", reduceOnly: false });
  const kept = JSON.parse(tab.items.get(FORM_KEPT_KEY));
  assert.deepEqual(kept, { sizing: "risk", usd: "100", coins: "", risk: "25", riskPct: "0.5", market: "HYPE" });
  assert.equal("stop" in kept || "entryPx" in kept || "reduceOnly" in kept, false, "a price typed for the market as it stood, and a switch, stay behind");

  // F5: the new page starts with the defaults and gets the size back on top of them
  const second = store(FORM);
  const back = startKeptSize({ storage: tab, reloaded: true, get: second.get, subscribe: second.subscribe, market: () => "HYPE", putCoins: (coins) => second.set({ coins }) });
  assert.deepEqual(back, { sizing: "risk", usd: "100", coins: "", risk: "25", riskPct: "0.5" });
  second.set(back);
  assert.deepEqual(sizeOf(second.get()), back);
  assert.equal(second.get().stop, "63", "the rest of the form is the new page's own");
  // and keeps what is typed next
  second.set({ sizing: "usd", usd: "40" });
  assert.equal(JSON.parse(tab.items.get(FORM_KEPT_KEY)).usd, "40");
});

test("a page that was not reloaded starts with the defaults and forgets what the tab had kept", () => {
  const tab = storage({ [FORM_KEPT_KEY]: JSON.stringify({ sizing: "usd", usd: "100", coins: "", risk: "100", riskPct: "0.5" }) });
  const page = store(FORM);
  assert.equal(startKeptSize({ storage: tab, reloaded: false, get: page.get, subscribe: page.subscribe, market: () => "HYPE", putCoins: (coins) => page.set({ coins }) }), null, "a link, a new start, a duplicated tab");
  assert.equal(tab.items.has(FORM_KEPT_KEY), false, "and a reload after it finds nothing older than this page");
  // frames that change nothing of the size write nothing
  let writes = 0;
  const counted = { ...tab, setItem: (key, value) => ((writes += 1), tab.setItem(key, value)) };
  const other = store(FORM);
  startKeptSize({ storage: counted, reloaded: false, get: other.get, subscribe: other.subscribe, market: () => "HYPE", putCoins: (coins) => other.set({ coins }) });
  other.notify();
  other.set({ stop: "61" });
  other.set({ usd: "1000" });
  assert.equal(writes, 1, "the first frame writes the size once; a price and the same size write nothing more");
});

test("what is not a size, whole, is not taken", () => {
  const good = { sizing: "size", usd: "1,000", coins: "0.5", risk: "", riskPct: "1.5" };
  assert.deepEqual(readKept(JSON.stringify(good)), good);
  for (const bad of [null, "", "x", "[]", "null", JSON.stringify({ ...good, sizing: "all" }), JSON.stringify({ ...good, usd: 100 }), JSON.stringify({ ...good, risk: null }), JSON.stringify({ ...good, coins: "9".repeat(25) }), JSON.stringify({ sizing: "usd", usd: "100" })]) {
    assert.equal(readKept(bad), null, String(bad));
  }
  // an extra field does not ride in
  assert.deepEqual(readKept(JSON.stringify({ ...good, stop: "1", reduceOnly: true })), good);
});

test("no storage, or one that throws: the defaults stand and nothing breaks", () => {
  const page = store(FORM);
  assert.equal(startKeptSize({ storage: null, reloaded: true, get: page.get, subscribe: page.subscribe, market: () => "HYPE", putCoins: (coins) => page.set({ coins }) }), null);
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
  assert.equal(startKeptSize({ storage: broken, reloaded: true, get: page.get, subscribe: page.subscribe, market: () => "HYPE", putCoins: (coins) => page.set({ coins }) }), null);
  const full = { getItem: () => null, removeItem: () => {}, setItem: () => { throw new Error("quota"); } };
  assert.equal(startKeptSize({ storage: full, reloaded: false, get: page.get, subscribe: page.subscribe, market: () => "HYPE", putCoins: (coins) => page.set({ coins }) }), null);
  page.set({ usd: "5" });
});

test("before the settings have come a form with no kept size is not kept; a kept one is, from the first moment", () => {
  const tab = storage();
  const page = store(FORM);
  let settled = false;
  assert.equal(startKeptSize({ storage: tab, reloaded: true, get: page.get, subscribe: page.subscribe, market: () => "HYPE", putCoins: (coins) => page.set({ coins }), settled: () => settled }), null);
  page.notify();
  assert.equal(tab.items.has(FORM_KEPT_KEY), false, "the factory's $1,000 does not take the place of the size saved in Setup at the next reload");
  settled = true;
  page.set({ usd: "300" });
  assert.equal(JSON.parse(tab.items.get(FORM_KEPT_KEY)).usd, "300");
  const again = store(FORM);
  const back = startKeptSize({ storage: tab, reloaded: true, get: again.get, subscribe: again.subscribe, market: () => "HYPE", putCoins: (coins) => again.set({ coins }), settled: () => false });
  again.set(back);
  again.set({ usd: "301" });
  assert.equal(JSON.parse(tab.items.get(FORM_KEPT_KEY)).usd, "301");
});

// The design's look at LEDGER 99: 10 HYPE typed, F5, the market changed meanwhile in another window, and the form stood at 10 BTC.
test("coins come back only on the market they were typed for, and not before that market is known; dollars and risk come back on any", () => {
  const text = JSON.stringify({ sizing: "size", usd: "250", coins: "10", risk: "25", riskPct: "1", market: "HYPE" });
  const reload = (kept) => {
    const tab = storage({ [FORM_KEPT_KEY]: kept });
    const page = store(FORM);
    let market = "";
    const back = startKeptSize({ storage: tab, reloaded: true, get: page.get, subscribe: page.subscribe, market: () => market, putCoins: (coins) => page.set({ coins }) });
    page.set(back);
    assert.deepEqual([page.get().usd, page.get().risk, page.get().coins], ["250", "25", ""], "no market yet: no coins");
    page.notify();
    assert.equal(tab.items.get(FORM_KEPT_KEY), kept, "and what is kept still waits");
    return { tab, page, on: (coin) => ((market = coin), page.notify()) };
  };
  const same = reload(text);
  same.on("HYPE");
  assert.equal(same.page.get().coins, "10");
  assert.equal(JSON.parse(same.tab.items.get(FORM_KEPT_KEY)).coins, "10");
  const other = reload(text);
  other.on("BTC");
  assert.equal(other.page.get().coins, "", "ten HYPE are not ten BTC");
  other.on("HYPE");
  assert.equal(other.page.get().coins, "", "nor do they come back later");
  // kept by a page that did not say the market
  const old = reload(JSON.stringify({ sizing: "size", usd: "250", coins: "10", risk: "25", riskPct: "1" }));
  old.on("HYPE");
  assert.equal(old.page.get().coins, "");
  // typed over before the market came: what was typed stays
  const typed = reload(text);
  typed.page.set({ coins: "3" });
  typed.on("HYPE");
  assert.equal(typed.page.get().coins, "3");
});
