// v1.3.1 (look-131, O.2): a pop-out window opened from a view-only page only watches too.
//
// The harm before: the core lets one desk page trade and answers the others HTTP 409 "view_only" (crates/kerf/src/api.rs, CONTROLLER_ONLY). It
// tells a page by the number in `X-Kerf-Connection`. A pop-out window carried no number ("a pop-out is a part of the desk page"), and a request
// that names no page is never refused. So the order panel in a window of its own, opened from the page that only watches, sent its order.
//
// Now the window carries the number of the page it was opened from: the page says it on a BroadcastChannel, the window's address names the page
// (src/pagePass.ts). A window whose page is not found carries nothing, as before.
//
// Here: the two sides and the channel between them, with no browser. The core's side (a number of a view-only page is refused, no number is
// not) is `a_second_page_is_view_only_until_it_takes_over` in crates/kerf/src/api.rs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAIM_MS, PAGE_BACK_MS, PAGE_PARAM, WHO_MS, newPageToken, pageAwaited, pageChannelName, pageOf, pageSide, passHeard, withPageParam } from "../src/pagePass.ts";
import { CONNECTION_HEADER, numberOwed, sessionRole, withConnection } from "../src/sessions.ts";

/**
 * A BroadcastChannel of one browser: what one party posts, every other party hears, later (a message is never delivered inside the call
 * that posted it). `settle()` delivers what is on its way, and the answers to it.
 */
function bus() {
  const parties = [];
  const onWay = [];
  return {
    join(hear) {
      const me = { hear };
      parties.push(me);
      return { post: (message) => void onWay.push({ from: me, message: structuredClone(message) }), leave: () => void parties.splice(parties.indexOf(me), 1) };
    },
    settle() {
      while (onWay.length > 0) {
        const { from, message } = onWay.shift();
        for (const party of [...parties]) if (party !== from) party.hear(message);
      }
    },
  };
}

/** A clock for the page's wait: `run(ms)` lets that much time pass. */
function clock() {
  let now = 0;
  const waiting = [];
  return {
    later: (fn, ms) => waiting.push({ at: now + ms, fn }),
    run(ms) {
      now += ms;
      for (const item of waiting.splice(0).sort((a, b) => a.at - b.at)) (item.at <= now ? item.fn() : waiting.push(item));
    },
  };
}

/** A desk page on the channel: its connection and the core's last word of the windows are set by the test, as the socket would. */
function deskPage(channel, time, { kept = null, seed = 1 } = {}) {
  let state = seed;
  // a different token per page, the same on every run
  const random = () => ((state = (state * 48271) % 2147483647), state / 2147483647);
  const page = { connection: null, sessions: null, saved: kept };
  // on the channel first, as the store is: a page that starts with a kept token asks at once
  let side = null;
  const link = channel.join((message) => side?.heard(message));
  side = pageSide(kept, {
    post: (message) => link.post(message),
    now: () => ({ connection: page.connection, viewOnly: sessionRole(page.sessions, page.connection) === "view-only" }),
    save: (token) => (page.saved = token),
    later: time.later,
    random,
  });
  page.token = side.token;
  /** the socket said this page's number, or the core said who trades */
  page.core = (connection, sessions) => {
    page.connection = connection;
    page.sessions = sessions;
    side.say();
    channel.settle();
  };
  page.close = () => link.leave();
  /** the tab unloads (a reload, a close): the page's last word to its windows, as `pagehide` says it */
  page.unload = () => {
    side.leave();
    channel.settle();
    link.leave();
  };
  channel.settle();
  return page;
}

/** A pop-out window on the channel, opened with `search`: it asks for its page, as the store does at its load. */
function popWindow(channel, search) {
  const mine = pageOf(search);
  const win = { pass: null };
  if (mine !== null) {
    const link = channel.join((message) => {
      const pass = passHeard(mine, message);
      if (pass) win.pass = pass;
    });
    link.post({ t: "who" });
    channel.settle();
  }
  /** what an order of this window goes out with */
  win.order = () => withConnection("/api/order/market", { method: "POST", body: "{}" }, 31, true, win.pass?.connection ?? null);
  win.role = () => sessionRole({ count: 2, controller: 7 }, 31, true, win.pass);
  return win;
}

const header = (init) => init?.headers?.[CONNECTION_HEADER] ?? null;

test("a window carries the number of the page it was opened from: the view-only page's window is view-only, the controller's trades", () => {
  const channel = bus();
  const time = clock();
  const controller = deskPage(channel, time, { seed: 11 });
  const watcher = deskPage(channel, time, { seed: 22 });
  assert.notEqual(controller.token(), watcher.token());
  const two = (id) => ({ count: 2, controller: id });
  controller.core(7, two(7));
  watcher.core(9, two(7));

  // opened from the page that only watches
  const watching = popWindow(channel, `?pop=panel&kind=order&${PAGE_PARAM}=${watcher.token()}`);
  assert.deepEqual(watching.pass, { connection: 9, viewOnly: true }, "its page answered");
  assert.equal(header(watching.order()), "9", "the order names the view-only page: the core refuses it as it refuses the page");
  assert.equal(watching.role(), "view-only", "the window says so, and what fires by itself is held back");

  // opened from the page that trades
  const trading = popWindow(channel, `?pop=panel&kind=order&${PAGE_PARAM}=${controller.token()}`);
  assert.deepEqual(trading.pass, { connection: 7, viewOnly: false });
  assert.equal(header(trading.order()), "7");
  assert.equal(trading.role(), "alone", "a part of the page that trades: nothing to say");

  // a GET and a route that is not the desk's carry nothing, whoever the page is
  assert.deepEqual(withConnection("/api/state", { method: "GET" }, 31, true, 9), { method: "GET" });
  assert.deepEqual(withConnection("/mcp", { method: "POST" }, 31, true, 9), { method: "POST" });

  // the watcher takes control (Take Control Here, on the page or in its window): the core tells every page, each page tells its windows
  controller.core(7, two(9));
  watcher.core(9, two(9));
  assert.deepEqual(watching.pass, { connection: 9, viewOnly: false });
  assert.equal(watching.role(), "alone");
  assert.deepEqual(trading.pass, { connection: 7, viewOnly: true }, "and the other page's window only watches now");
  assert.equal(trading.role(), "view-only");

  // the page's socket dropped and came back under another number: its windows carry the new one
  controller.core(null, null);
  assert.deepEqual(trading.pass, { connection: null, viewOnly: false });
  assert.equal(header(trading.order()), null, "no number while its page has none: nothing is blocked on a guess");
  controller.core(14, { count: 2, controller: 9 });
  assert.equal(header(trading.order()), "14");
  assert.equal(trading.role(), "view-only");
});

test("a window whose page is not found carries nothing, as before", () => {
  const channel = bus();
  const time = clock();
  const page = deskPage(channel, time, { seed: 5 });
  page.core(7, { count: 2, controller: 8 });
  // an address with no page in it (a window opened by an older page, a bookmark)
  const plain = popWindow(channel, "?pop=panel&kind=order");
  assert.equal(plain.pass, null);
  assert.equal(header(plain.order()), null);
  assert.equal(plain.role(), "alone");
  // an address that names a page of another browser, or one that is closed
  const stray = popWindow(channel, `?pop=panel&kind=order&${PAGE_PARAM}=${newPageToken(() => 0.5)}`);
  assert.equal(stray.pass, null);
  assert.equal(header(stray.order()), null);
  // what is not a page's word changes nothing
  const token = page.token();
  for (const odd of [null, "page", {}, { t: "page" }, { t: "page", page: "someone-else", connection: 7, viewOnly: true }, { t: "who" }, { t: "taken", page: token }]) assert.equal(passHeard(token, odd), null, JSON.stringify(odd));
  assert.deepEqual(passHeard(token, { t: "page", page: token, connection: "7", viewOnly: true }), { connection: null, viewOnly: false }, "a number is a number; no number, no view-only");
  assert.equal(passHeard(null, { t: "page", page: token, connection: 7, viewOnly: true }), null);
});

// LEDGER 142: the moment a view-only page loads again. Its window kept the number of a connection that is gone, and the core refuses
// nobody by such a number: the window traded until the page was back. Now the page says it is on its way, and the window waits for it.
test("a window holds its entries while its page is on its way: a reload, a socket that comes back, the first question", () => {
  const post = { method: "POST" };
  const held = (win, askedAt, heardAt, now) => numberOwed("/api/order/market", post, null, true, pageAwaited(win.pass, askedAt, heardAt, now));
  const channel = bus();
  const time = clock();
  const page = deskPage(channel, time, { seed: 9 });
  page.core(7, { count: 2, controller: 8 });
  const win = popWindow(channel, `?pop=panel&kind=order&${PAGE_PARAM}=${page.token()}`);
  assert.deepEqual(win.pass, { connection: 7, viewOnly: true });
  assert.equal(held(win, 0, 0, 10), false, "a page that named its number: the window sends, and the core answers by the number");

  // the tab loads again: the page's last word is that it has no connection
  const token = page.token();
  page.unload();
  assert.deepEqual(win.pass, { connection: null, viewOnly: false });
  assert.equal(header(win.order()), null, "the number of the connection that is gone is not carried");
  assert.equal(held(win, 0, 1000, 1000), true, "and nothing that starts trading leaves the window");
  assert.equal(held(win, 0, 1000, 1000 + PAGE_BACK_MS - 1), true);
  assert.equal(numberOwed("/api/orders/cancel", post, null, true, pageAwaited(win.pass, 0, 1000, 1000)), false, "a cancel goes as always");
  // the page is back under its token and still only watches: the window carries its new number
  const back = deskPage(channel, time, { kept: token, seed: 9 });
  time.run(CLAIM_MS);
  channel.settle();
  back.core(12, { count: 2, controller: 8 });
  assert.deepEqual(win.pass, { connection: 12, viewOnly: true });
  assert.equal(held(win, 0, 1400, 1500), false);
  assert.equal(header(win.order()), "12");

  // a page whose socket dropped says the same, by `say()`: its windows wait for the socket
  back.core(null, null);
  assert.deepEqual(win.pass, { connection: null, viewOnly: false });
  assert.equal(held(win, 0, 2000, 2100), true);
  // a page that never comes back counts as not found after PAGE_BACK_MS: the window sends as a window with no page does
  assert.equal(held(win, 0, 2000, 2000 + PAGE_BACK_MS), false);

  // the first question: a window that has just asked waits for the answer, and no longer than WHO_MS (a page that is closed never answers)
  assert.equal(pageAwaited(null, 5000, null, 5000 + WHO_MS - 1), true);
  assert.equal(pageAwaited(null, 5000, null, 5000 + WHO_MS), false);
  assert.equal(pageAwaited(null, null, null, 5000), false, "an address with no page in it: nothing is awaited");
  assert.ok(WHO_MS > CLAIM_MS, "a page that still claims its token answers within the window's wait");
});

test("the token: kept through a reload of the tab, changed in a duplicated tab", () => {
  const channel = bus();
  const time = clock();
  const first = deskPage(channel, time, { seed: 3 });
  assert.match(first.token(), /^[a-z0-9]{12}$/);
  assert.equal(first.saved, first.token(), "a new tab keeps its token for a reload");
  first.core(7, null);
  const win = popWindow(channel, `?pop=chart&${PAGE_PARAM}=${first.token()}`);
  assert.deepEqual(win.pass, { connection: 7, viewOnly: false });

  // the tab is duplicated: the copy starts with the same token and asks; the first page says it is taken
  const copy = deskPage(channel, time, { kept: first.token(), seed: 4 });
  assert.notEqual(copy.token(), first.token(), "the copy took a new token");
  assert.equal(copy.saved, copy.token());
  copy.core(9, { count: 2, controller: 7 });
  assert.deepEqual(win.pass, { connection: 7, viewOnly: false }, "the first page's window still goes by the first page");

  // the first tab is reloaded: the page that held the token is gone, nobody says it is taken
  first.close();
  const again = deskPage(channel, time, { kept: first.token(), seed: 6 });
  assert.equal(again.token(), first.token());
  again.core(15, { count: 2, controller: 9 });
  assert.deepEqual(win.pass, { connection: 7, viewOnly: false }, "until the wait is over the page says nothing of itself");
  time.run(CLAIM_MS);
  channel.settle();
  assert.deepEqual(win.pass, { connection: 15, viewOnly: true }, "then its windows go by it again");
  // a kept token that is not one is not used
  assert.match(deskPage(channel, time, { kept: "<script>", seed: 8 }).token(), /^[a-z0-9]{12}$/);
});

test("the address of a window names its page, and nothing else changes in it", () => {
  const token = "abc123def456";
  assert.equal(withPageParam("/?pop=chart&coin=BTC", token), `/?pop=chart&coin=BTC&${PAGE_PARAM}=${token}`);
  assert.equal(withPageParam("/desk", token), `/desk?${PAGE_PARAM}=${token}`);
  assert.equal(withPageParam("/?pop=dom#x", token), `/?pop=dom&${PAGE_PARAM}=${token}#x`);
  assert.equal(withPageParam(`/?pop=dom&${PAGE_PARAM}=zzzzzzzzzzzz`, token), `/?pop=dom&${PAGE_PARAM}=zzzzzzzzzzzz`, "a window opened from a window keeps the page of the first");
  assert.equal(withPageParam("/?pop=dom", null), "/?pop=dom");
  assert.equal(withPageParam("/?pop=dom", "no good"), "/?pop=dom");
  assert.equal(pageOf(`?pop=chart&${PAGE_PARAM}=${token}&share=1`), token);
  assert.equal(pageOf("?pop=chart"), null);
  assert.equal(pageOf(`?pop=chart&${PAGE_PARAM}=%3Cb%3E`), null);
  assert.equal(pageChannelName("8787"), "kerf-desk-page-8787");
  assert.equal(pageChannelName(""), "kerf-desk-page-default");
});
