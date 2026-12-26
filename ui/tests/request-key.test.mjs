// An entry that got no answer and is sent again is the same request to the core: the same key (TASK 1.3.0 K.3, "a second order after a lost answer").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ENTRY_ROUTES } from "../src/pressGuard.ts";
import { KEY_KEEP_MS, REQUEST_KEY_HEADER, WINDOW_SHOWS_HEADER, answeredByCore, keyFor, windowShows } from "../src/requestKey.ts";

/** Keys that can be told apart: k1, k2, ... */
function counter() {
  let n = 0;
  return () => `k${(n += 1)}`;
}

const BUY = { coin: "BTC", is_buy: true, size: 1 };

test("an entry that got no answer goes out again under the same key; one the core answered is over", () => {
  const make = counter();
  const first = keyFor("/api/order/market", BUY, 1_000, make);
  assert.equal(first.key, "k1");
  first.lost();
  // the person presses again: the same route and the same order
  const again = keyFor("/api/order/market", { ...BUY }, 4_000, make);
  assert.equal(again.key, "k1", "the core does it once");
  again.lost();
  const third = keyFor("/api/order/market", BUY, 9_000, make);
  assert.equal(third.key, "k1");
  // this time the core answers (with the first answer): the entry is over, and the next press is another order
  third.answered();
  assert.equal(keyFor("/api/order/market", BUY, 9_500, make).key, "k2");
});

test("an entry that was answered is never sent under its key again, done or refused", () => {
  const make = counter();
  const done = keyFor("/api/oneclick/order", { coin: "ETH", px: 1465 }, 0, make);
  done.answered();
  assert.equal(keyFor("/api/oneclick/order", { coin: "ETH", px: 1465 }, 50, make).key, "k2");
  // a refusal in the core's words is an answer; a request that never came back is not
  assert.equal(
    answeredByCore(
      Object.assign(new Error("Stale price"), {
        raw: "stale price",
        status: 400,
      }),
    ),
    true,
  );
  assert.equal(answeredByCore(Object.assign(new Error("refused"), { raw: "" })), true);
  assert.equal(
    answeredByCore(
      Object.assign(new Error("The KERF engine has stopped answering."), {
        silent: true,
      }),
    ),
    false,
  );
  assert.equal(answeredByCore(new Error("No answer from the local KERF engine.")), false);
  assert.equal(answeredByCore(undefined), false);
});

test("another order, another market or another route is another key, also beside one that got no answer", () => {
  const make = counter();
  keyFor("/api/order/market", BUY, 0, make).lost();
  assert.equal(keyFor("/api/order/market", { ...BUY, size: 2 }, 100, make).key, "k2", "another size is another order");
  assert.equal(keyFor("/api/order/market", { ...BUY, coin: "ETH" }, 100, make).key, "k3");
  assert.equal(keyFor("/api/order/limit", BUY, 100, make).key, "k4");
  assert.equal(keyFor("/api/order/market", BUY, 100, make).key, "k1", "and the one that got no answer still has its key");
});

test("after the core's two minutes the key is not sent again: the core would not know it", () => {
  const make = counter();
  keyFor("/api/twap/start", BUY, 10_000, make).lost();
  const late = keyFor("/api/twap/start", BUY, 10_000 + KEY_KEEP_MS - 1, make);
  assert.equal(late.key, "k1");
  // lost again: the two minutes still count from the first time it was sent
  late.lost();
  assert.equal(keyFor("/api/twap/start", BUY, 10_000 + KEY_KEEP_MS, make).key, "k2");
});

test("of two like entries on their way that both got no answer, the first one's key stays", () => {
  const make = counter();
  const a = keyFor("/api/oneclick/order", BUY, 0, make);
  const b = keyFor("/api/oneclick/order", BUY, 10, make);
  assert.notEqual(a.key, b.key, "two presses on purpose (Allow repeat clicks) are two orders");
  a.lost();
  b.lost();
  assert.equal(keyFor("/api/oneclick/order", BUY, 500, make).key, a.key);
  // the answer of the other one does not take the first one's key away
  b.answered();
  assert.equal(keyFor("/api/oneclick/order", BUY, 600, make).key, a.key);
});

test("a key is one the core takes: 32 hex digits, and no two are alike", () => {
  const keys = new Set();
  for (let i = 0; i < 200; i += 1) keys.add(keyFor("/api/order/market", { i }).key);
  assert.equal(keys.size, 200);
  for (const key of keys) assert.match(key, /^[0-9a-f]{32}$/);
});

test("an entry says what its window shows: the mode, the network and the account the panels show", () => {
  assert.equal(windowShows({ exec_mode: "paper", network: "mainnet", account: null }), "paper mainnet -");
  assert.equal(
    windowShows({
      exec_mode: "live",
      network: "testnet",
      account: "0x00000000000000000000000000000000000000aa",
    }),
    "live testnet 0x00000000000000000000000000000000000000aa",
  );
  // a window that has not heard the desk yet says nothing, and the core answers it as it answers a script
  assert.equal(windowShows(null), null);
  assert.equal(WINDOW_SHOWS_HEADER.toLowerCase(), "x-kerf-shows");
  const store = readFileSync(new URL("../src/store.ts", import.meta.url), "utf8");
  const post = store.slice(store.indexOf("export function post<"), store.indexOf("export function postFile<"));
  // what the panels show (`shown`), not the snapshot behind them, and only where something enters: a cancel or a close is never held back
  assert.match(post, /const shows = isEntryRoute\(path\) \? windowShows\(shown\.hello\) : null;/);
  assert.match(post, /if \(shows\) headers\[WINDOW_SHOWS_HEADER\] = shows;/);
  const core = readFileSync(new URL("../../crates/kerf/src/request_key.rs", import.meta.url), "utf8");
  assert.match(core, /pub const SHOWS_HEADER: &str = "x-kerf-shows";/);
});

test("the page's post sends the key with every route that enters, and with no other", () => {
  const store = readFileSync(new URL("../src/store.ts", import.meta.url), "utf8");
  const post = store.slice(store.indexOf("export function post<"), store.indexOf("export function postFile<"));
  assert.match(post, /const key = isEntryRoute\(path\) \? keyFor\(path, body\) : undefined;/);
  assert.match(post, /if \(key\) headers\[REQUEST_KEY_HEADER\] = key\.key;/);
  assert.match(post, /answeredByCore\(error\) \? key\.answered\(\) : key\.lost\(\)/);
  // the key is taken after the press guard let the entry out: an entry that was not sent takes none
  assert.ok(post.indexOf("admitEntry(") < post.indexOf("keyFor("));
  assert.equal(REQUEST_KEY_HEADER.toLowerCase(), "x-kerf-request");
  // the core holds its own list to this one (crates/kerf/src/request_key_tests.rs)
  const core = readFileSync(new URL("../../crates/kerf/src/request_key.rs", import.meta.url), "utf8");
  const list = core.slice(core.indexOf("pub const ENTRY_ROUTES"), core.indexOf("];", core.indexOf("pub const ENTRY_ROUTES")));
  assert.deepEqual(
    [...list.matchAll(/"(\/api\/[^"]+)"/g)].map((m) => m[1]),
    [...ENTRY_ROUTES],
  );
});
