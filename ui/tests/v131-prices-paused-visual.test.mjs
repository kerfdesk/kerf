// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The feed goes silent and comes back, as a person sees it (a newcomer met "STALE_FEED ... engines held" twice): the alarm in plain words, the strip,
// and one line at the end, not before the end.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startDesk } from "./desk-page.mjs";
import { findBrowser } from "./browser.mjs";

const skip = findBrowser() ? false : "no Chrome, Edge or Chromium found; set BROWSER";
let desk;
before(async () => {
  if (!skip) desk = await startDesk("prices-paused");
});
after(async () => {
  await desk?.stop();
});

const toasts = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-toast-dismiss]")].map((button) => button.parentElement.innerText));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test("a silent feed: the alarm says it in words, nothing says that prices are back while they are not, and then one line does", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    window.__SILENT = true;
    box.mangle = (raw) => {
      const message = was ? was(raw) : raw;
      if (message.t !== "state") return message;
      const alert = { id: 9_000, t_ms: 1_000, level: "critical", coin: "", message: "STALE_FEED: the market data connection is open but has said nothing for 12 s - engines held, reconnecting", sound: null };
      const alerts = [alert, ...(message.alerts ?? [])];
      if (!window.__SILENT) return { ...message, alerts };
      return {
        ...message,
        alerts,
        feed: { ...message.feed, connected: true, silent_ms: 12_000 },
        feed_watchdog: { state: "STALE_FEED", held_ms: 6_000, waiting_for: ["open orders", "account"], trips: 1, last_trip_ms: 1, last_recovery_ms: null },
        stale: { [message.selected.coin]: "STALE_FEED: waiting for the REST re-sync after a silent market data stall (open orders, account)" },
      };
    };
  });
  // the simulated clock stands in a test: each run sends the state again
  await desk.run(8);
  await desk.page.waitFor(() => /Prices paused, reconnecting\. Your bots and tools wait\./.test(document.body.innerText), { what: "the alarm in words" });
  const alarm = (await toasts()).find((text) => /Prices paused/.test(text));
  assert.match(alarm, /STALE_FEED\s*\nPrices paused/, "the code is in the caption, above the words");
  assert.doesNotMatch(alarm, /engines held/);
  assert.equal(await desk.exists("[data-link-strip]"), true, "the strip stands while it lasts");
  await wait(1_200);
  await desk.run(8);
  await wait(1_000);
  assert.ok(!(await toasts()).some((text) => /Prices are back/.test(text)), "not back yet");
  assert.doesNotMatch(await desk.page.evaluate(() => document.body.innerText.replace(/· STALE_FEED/g, "")), /STALE_FEED/, "the code is nowhere else on the page");
  await desk.page.evaluate(() => {
    window.__SILENT = false;
  });
  await desk.run(8);
  await desk.page.waitFor(() => /Prices are back\. Your bots and tools go on\./.test(document.body.innerText), { what: "the line at the end", timeout: 8_000 });
  assert.equal((await toasts()).filter((text) => /Prices are back/.test(text)).length, 1);
  await desk.page.waitFor(() => document.querySelector("[data-link-strip]") === null, { what: "the strip gone" });
});
