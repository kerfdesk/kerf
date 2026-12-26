// The strip under the header while the desk has no prices or no link: one strip, the gravest reason, how long, what KERF does, and the way to Desk health.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { feedIsOld, lostFor, lostReasons } from "../src/linkLost.ts";
import { skip, startDesk } from "./desk-page.mjs";

const ok = { link: "open", linkMs: null, feed: { connected: true, silent_ms: 80 }, feedMs: null, watchdog: { state: "ok" } };
const ids = (input) => lostReasons({ ...ok, ...input }).map((r) => r.id);

test("no reason, no strip; a feed that is silent, down or never there says which, and a lost engine is the only thing said", () => {
  assert.deepEqual(ids({}), []);
  assert.deepEqual(ids({ feed: { connected: true, silent_ms: 5000 } }), [], "five seconds is not old yet");
  assert.deepEqual(ids({ feed: { connected: true, silent_ms: 5001 } }), ["silent"]);
  assert.deepEqual(ids({ feed: { connected: false, silent_ms: 9000 }, feedMs: 100 }), ["feed"]);
  assert.deepEqual(ids({ feed: { connected: false, silent_ms: 1.7e12 }, feedMs: 900 }), [], "a desk that is just starting");
  assert.deepEqual(ids({ feed: { connected: false, silent_ms: 1.7e12 }, feedMs: 6000 }), ["feed"]);
  assert.equal(lostReasons({ ...ok, feed: { connected: false, silent_ms: 1.7e12 }, feedMs: 6000 })[0].ms, 6000, "the time is this page's, not since 1970");
  assert.deepEqual(ids({ link: "closed", linkMs: 0, feed: { connected: false, silent_ms: 60_000 }, watchdog: { state: "STALE_FEED", held_ms: 1 } }), ["link"]);
  assert.deepEqual(ids({ feed: { connected: true, silent_ms: 8000 }, watchdog: { state: "STALE_FEED", held_ms: 7000, waiting_for: ["orders", "account"] } }), ["silent", "held"]);
  assert.match(lostReasons({ ...ok, watchdog: { state: "STALE_FEED", held_ms: 7000, waiting_for: ["orders", "account"] } })[0].doing, /orders and account have been read again/);
  assert.equal(feedIsOld({ connected: true, silent_ms: 5001 }), true);
  assert.equal(feedIsOld({ connected: false, silent_ms: 1.7e12 }), false);
  assert.deepEqual([lostFor(null), lostFor(8400), lostFor(64_000)], ["", "8 s", "1 min 04 s"]);
});

let desk;
before(async () => {
  if (!skip) desk = await startDesk("link");
});
after(async () => {
  await desk?.stop();
});

test("a silent feed with the engines held: one strip of 32 px, +1, grey figures, the exits as they were, Desk health opens", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.settled();
  const look = () =>
    desk.page.evaluate(() => {
      const strip = document.querySelector("[data-link-strip]");
      const flatten = document.querySelector("[data-desk-bar] [data-kill-switches] .btn-sell");
      const style = getComputedStyle(flatten);
      return {
        strips: document.querySelectorAll("[data-link-strip]").length,
        height: strip ? Math.round(strip.getBoundingClientRect().height) : 0,
        text: strip?.innerText.replace(/\s+/g, " ").trim() ?? null,
        old: document.querySelector("[data-desk-shell]").hasAttribute("data-prices-old"),
        flatten: [style.color, style.backgroundColor, flatten.disabled],
        page: document.documentElement.scrollWidth <= innerWidth,
      };
    });
  const was = await look();
  assert.deepEqual([was.strips, was.old], [0, false]);
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (m) => (m.t === "state" ? { ...m, feed: { connected: true, silent_ms: 8200, reconnects: 1 }, feed_watchdog: { ...m.feed_watchdog, state: "STALE_FEED", held_ms: 7000, waiting_for: ["orders"] } } : m);
  });
  await desk.run(6);
  await desk.page.waitFor(() => document.querySelector("[data-link-strip]") !== null, { what: "the strip" });
  const now = await look();
  assert.deepEqual([now.strips, now.height, now.old, now.page], [1, 32, true, true]);
  assert.match(now.text, /^No prices from Hyperliquid 8 s KERF opens the connection again if the silence lasts\. \+1 Desk health$/);
  assert.deepEqual(now.flatten, was.flatten, "Flatten all is as it was");
  await desk.page.click(() => document.querySelector("[data-link-strip-health]"));
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') !== null, { what: "Desk Health open" });
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  await desk.run(6);
  await desk.page.waitFor(() => document.querySelector("[data-link-strip]") === null, { what: "the strip gone" });
});
