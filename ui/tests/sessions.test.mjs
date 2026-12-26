// The second window of the desk, without a browser (src/sessions.ts): what the core's `ui_sessions` says, which role this page has, the
// connection header every non-GET /api request carries, and the view-only answer. The page itself (the banner, Take control, the toast)
// is checked in a browser in tests/v113-ui-a-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { CONNECTION_HEADER, NUMBER_OWED, STARTS_TRADING, TAKEOVER_ROUTE, TAKE_CONTROL, TAKING_CONTROL, VIEW_ONLY_BANNER, controllerNote, isViewOnlyAnswer, numberOwed, parseUiSessions, sessionRole, viewOnlyText, withConnection } from "../src/sessions.ts";

// v1.3.1 (LEDGER 142). The core refuses a view-only page by the number on its request; a request with no number it refuses to nobody. A page
// learns its number from the first message of its socket, so a page that only watches could trade in the moment before that: while it loads
// again, and while its socket comes back after the laptop slept. What starts trading now waits for the number.
test("what starts trading is not sent by a window that does not know its number yet; the list is the core's own", () => {
  const rust = readFileSync(new URL("../../crates/kerf/src/api.rs", import.meta.url), "utf8");
  const list = /const CONTROLLER_ONLY: &\[&str\] = &\[([\s\S]*?)\n\];/.exec(rust);
  assert.ok(list, "the core's list is where it was");
  const core = [...list[1].matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]);
  assert.ok(core.length >= 30, `the core's list is read (${core.length})`);
  assert.deepEqual([...STARTS_TRADING].sort(), [...core].sort(), "the page holds back what the core would refuse, and nothing else");

  const post = { method: "POST" };
  // a desk page: held until the socket named it
  assert.equal(numberOwed("/api/order/market", post, null), true);
  assert.equal(numberOwed("/api/order/market", post, 7), false);
  assert.equal(numberOwed("/api/order/market?x=1", post, null), true, "the route, whatever follows it");
  for (const route of core) assert.equal(numberOwed(route, post, null), true, route);
  // what the core never refuses goes as always: cancels, closes, the kill switches, the takeover, every read
  for (const route of ["/api/orders/cancel", "/api/cancel/all", "/api/positions/close", "/api/flatten", "/api/kill", "/api/candles/watch", TAKEOVER_ROUTE, "/api/chase/stop", "/api/script/strategy/stop"]) {
    assert.equal(numberOwed(route, post, null), false, route);
  }
  assert.equal(numberOwed("/api/order/market", undefined, null), false, "a read");
  assert.equal(numberOwed("/api/order/market", { method: "GET" }, null), false);
  // a pop-out window has no number of its own: it is held while its page is awaited, and only then
  assert.equal(numberOwed("/api/order/market", post, null, true, false), false, "a window whose page is not found sends as before");
  assert.equal(numberOwed("/api/order/market", post, null, true, true), true);
  assert.equal(numberOwed("/api/orders/cancel", post, null, true, true), false);
  assert.equal(NUMBER_OWED, "Not sent: this window is not connected to KERF yet. Try again in a moment.");
});

test("the words and the route of the contract", () => {
  assert.equal(CONNECTION_HEADER, "X-Kerf-Connection");
  assert.equal(TAKEOVER_ROUTE, "/api/ui/takeover");
  assert.equal(VIEW_ONLY_BANNER, "View-only: another KERF window has control. You can watch, cancel and close here; new orders are blocked.");
  assert.equal(TAKE_CONTROL, "Take Control Here");
  assert.equal(TAKING_CONTROL, "Taking control…");
  // the window that holds the control says it quietly, with the number of the others
  assert.equal(controllerNote(2), "This window has control · 1 other KERF window is open in view-only mode.");
  assert.equal(controllerNote(3), "This window has control · 2 other KERF windows are open in view-only mode.");
  assert.equal(controllerNote(1), "This window has control · 1 other KERF window is open in view-only mode.", "never fewer than one other");
});

test("ui_sessions is read as it comes: a count, and the controller when the core names one; anything else is nothing", () => {
  assert.deepEqual(parseUiSessions({ t: "ui_sessions", count: 2, controller: 7 }), { count: 2, controller: 7 });
  assert.deepEqual(parseUiSessions({ t: "ui_sessions", count: 1, controller: 3 }), { count: 1, controller: 3 });
  assert.deepEqual(parseUiSessions({ t: "ui_sessions", count: 3 }), { count: 3, controller: null });
  assert.deepEqual(parseUiSessions({ t: "ui_sessions", count: 2, controller: "7" }), { count: 2, controller: null }, "an id is a number");
  for (const odd of [{}, { count: "2" }, { count: NaN }, { count: -1 }, { count: null }, { count: Infinity }]) assert.equal(parseUiSessions(odd), null, JSON.stringify(odd));
});

test("alone, controller or view-only: more than one window and another holds the control", () => {
  // one window, no message (an older core, the sandbox), a count of 0: nothing to say
  assert.equal(sessionRole(null, 5), "alone");
  assert.equal(sessionRole({ count: 1, controller: 5 }, 5), "alone");
  assert.equal(sessionRole({ count: 0, controller: null }, 5), "alone");
  // two windows
  assert.equal(sessionRole({ count: 2, controller: 5 }, 5), "controller");
  assert.equal(sessionRole({ count: 2, controller: 6 }, 5), "view-only");
  assert.equal(sessionRole({ count: 4, controller: 1 }, 5), "view-only");
  // a window that does not know its own number is never view-only: nothing is held back on a guess
  assert.equal(sessionRole({ count: 2, controller: 6 }, null), "alone");
  // a core that names no controller: every window is view-only until one takes control
  assert.equal(sessionRole({ count: 2, controller: null }, 5), "view-only");
  // a pop-out window is a part of the desk page, never a second window
  assert.equal(sessionRole({ count: 2, controller: 6 }, 5, true), "alone");
});

test("every non-GET /api request carries the connection header; a GET, a route that is not the desk's, a pop-out and a page without a number do not", () => {
  const post = withConnection("/api/chase/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, 12);
  assert.equal(post.headers[CONNECTION_HEADER], "12");
  assert.equal(post.headers["Content-Type"], "application/json", "the headers it had stay");
  assert.equal(post.body, "{}");
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) assert.equal(withConnection("/api/x", { method }, 3).headers[CONNECTION_HEADER], "3", method);
  // a file upload has its own content type
  assert.equal(withConnection("/api/import", { method: "POST", headers: { "Content-Type": "application/octet-stream" } }, 4).headers["Content-Type"], "application/octet-stream");
  // no init at all is a GET
  assert.equal(withConnection("/api/state", undefined, 12), undefined);
  assert.deepEqual(withConnection("/api/state", { method: "GET" }, 12), { method: "GET" });
  assert.deepEqual(withConnection("/api/state", {}, 12), {});
  assert.deepEqual(withConnection("/api/x", { method: "HEAD" }, 12), { method: "HEAD" });
  // not one of the desk's routes
  assert.deepEqual(withConnection("/mcp", { method: "POST" }, 12), { method: "POST" });
  assert.deepEqual(withConnection("https://example.com/api/x", { method: "POST" }, 12), { method: "POST" });
  // a pop-out window, and a page the socket has not numbered yet
  assert.deepEqual(withConnection("/api/x", { method: "POST" }, 12, true), { method: "POST" });
  assert.deepEqual(withConnection("/api/x", { method: "POST" }, null), { method: "POST" });
  // the headers it was given in another shape
  assert.equal(withConnection("/api/x", { method: "POST", headers: new Headers({ A: "b" }) }, 9).headers.a, "b");
  assert.equal(withConnection("/api/x", { method: "POST", headers: [["A", "b"]] }, 9).headers.A, "b");
  // the init it was given is not changed
  const given = { method: "POST", headers: { A: "b" } };
  withConnection("/api/x", given, 1);
  assert.deepEqual(given, { method: "POST", headers: { A: "b" } });
});

test("a view-only answer is HTTP 409 with an error that starts view_only; its reason goes to a toast without the machine prefix", () => {
  assert.equal(isViewOnlyAnswer(409, "view_only: another KERF window holds the control"), true);
  assert.equal(isViewOnlyAnswer(409, "  VIEW_ONLY: x"), true);
  assert.equal(isViewOnlyAnswer(409, "view_only"), true);
  assert.equal(isViewOnlyAnswer(200, "view_only: x"), false, "the status says it");
  assert.equal(isViewOnlyAnswer(409, "the order was refused"), false, "another conflict is no view-only answer");
  assert.equal(isViewOnlyAnswer(403, "view_only: x"), false);
  assert.equal(viewOnlyText("view_only: another KERF window holds the control. Press Take control to trade here."), "another KERF window holds the control. Press Take control to trade here.");
  assert.equal(viewOnlyText("view_only"), "this window is view-only: another KERF window holds the control");
  assert.equal(viewOnlyText("view_only: "), "this window is view-only: another KERF window holds the control");
});
